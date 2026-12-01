'use strict';

/**
 * Pre-reset / maintenance backup helper.
 * Isolated Peshawar development writes only under QMS_RUNTIME_ROOT/backups.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function formatBytes(bytes, decimals = 2) {
  if (!bytes || bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function calculateChecksum(data) {
  const jsonStr = typeof data === 'string' ? data : JSON.stringify(data);
  return crypto.createHash('sha256').update(jsonStr).digest('hex');
}

async function getBackupDirectory(dal) {
  if (process.env.TEST_BACKUP_DIR) {
    if (!fs.existsSync(process.env.TEST_BACKUP_DIR)) {
      fs.mkdirSync(process.env.TEST_BACKUP_DIR, { recursive: true });
    }
    return process.env.TEST_BACKUP_DIR;
  }

  if (process.env.QMS_PESHAWAR_DEV === '1') {
    if (!process.env.QMS_RUNTIME_ROOT) {
      throw new Error('QMS_PESHAWAR_DEV=1 requires QMS_RUNTIME_ROOT for backup isolation.');
    }
    const dir = path.join(process.env.QMS_RUNTIME_ROOT, 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  try {
    if (dal && typeof dal.getSystemSettings === 'function') {
      const settings = await dal.getSystemSettings();
      if (settings?.backupSettings?.customPath) {
        const customPath = String(settings.backupSettings.customPath).trim();
        if (customPath) {
          if (!fs.existsSync(customPath)) {
            try { fs.mkdirSync(customPath, { recursive: true }); } catch (_) {}
          }
          if (fs.existsSync(customPath)) return customPath;
        }
      }
    }
  } catch (err) {
    console.warn('⚠️ Could not fetch custom backup path, using default:', err.message);
  }

  const documentsPath = path.join(os.homedir(), 'Documents', 'HospitalQMS_Backups');
  if (!fs.existsSync(documentsPath)) {
    fs.mkdirSync(documentsPath, { recursive: true });
  }
  return documentsPath;
}

async function queryRows(conn, sql) {
  const result = await conn.query(sql);
  return result.rows || [];
}

function upsertSql(table, row) {
  const cols = Object.keys(row || {});
  if (!cols.length) return null;
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const updates = cols.filter((c) => c !== 'id').map((c) => `${c}=EXCLUDED.${c}`).join(', ');
  const sql = updates
    ? `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (id) DO UPDATE SET ${updates}`
    : `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`;
  return { sql, values: cols.map((c) => row[c]) };
}

/**
 * Creates and verifies a recoverable JSON snapshot before destructive reset.
 */
async function createAndVerifyPreResetBackup({ dal, dbConnection, adminUser } = {}) {
  if (!dal && !dbConnection) {
    throw new Error('Pre-execution backup failed: DAL or dbConnection is required for backup');
  }

  const backupDir = await getBackupDirectory(dal);
  const conn = dbConnection || (dal && dal.pool);
  if (!conn || typeof conn.query !== 'function') {
    throw new Error('Pre-execution backup failed: no queryable database connection');
  }

  const departments = await queryRows(conn, 'SELECT * FROM departments ORDER BY created_at ASC');
  const counters = await queryRows(conn, 'SELECT * FROM counters ORDER BY counter_number ASC');
  const tickets = await queryRows(conn, 'SELECT * FROM tickets ORDER BY generated_at ASC');
  let users = [];
  let temporaryCalls = [];
  let dispensers = [];
  let displays = [];
  let settings = [];
  try { users = await queryRows(conn, 'SELECT * FROM users ORDER BY created_at ASC'); } catch (_) {}
  try { temporaryCalls = await queryRows(conn, 'SELECT * FROM temporary_call_requests ORDER BY requested_at ASC'); } catch (_) {}
  try { dispensers = await queryRows(conn, 'SELECT * FROM dispensers ORDER BY created_at ASC'); } catch (_) {}
  try { displays = await queryRows(conn, 'SELECT * FROM displays ORDER BY created_at ASC'); } catch (_) {}
  try { settings = await queryRows(conn, 'SELECT * FROM system_settings ORDER BY id ASC'); } catch (_) {}

  const payload = {
    type: 'pre_reset_backup',
    version: 2,
    createdAt: new Date().toISOString(),
    createdBy: adminUser || null,
    counts: {
      departments: departments.length,
      counters: counters.length,
      tickets: tickets.length,
      users: users.length,
      temporaryCalls: temporaryCalls.length,
      dispensers: dispensers.length,
      displays: displays.length,
      settings: settings.length,
    },
    data: {
      departments,
      counters,
      tickets,
      users,
      temporary_call_requests: temporaryCalls,
      dispensers,
      displays,
      system_settings: settings,
    },
  };

  payload.checksum = calculateChecksum({
    counts: payload.counts,
    data: payload.data,
    createdAt: payload.createdAt,
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `pre-reset-backup-${stamp}.json`;
  const filePath = path.join(backupDir, filename);
  const serialized = JSON.stringify(payload, null, 2);
  fs.writeFileSync(filePath, serialized, 'utf8');

  if (!fs.existsSync(filePath)) {
    throw new Error('Backup verification failed: backup file missing after write');
  }
  const stat = fs.statSync(filePath);
  if (!stat.size || stat.size < 16) {
    throw new Error('Backup verification failed: backup file is empty or too small');
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new Error(`Backup verification failed: JSON parse error (${e.message})`);
  }

  if (!parsed || parsed.checksum !== payload.checksum) {
    throw new Error('Backup verification failed: checksum mismatch');
  }
  if (!parsed.counts || parsed.counts.tickets !== tickets.length) {
    throw new Error('Backup verification failed: ticket count mismatch');
  }
  if (parsed.counts.users !== users.length) {
    throw new Error('Backup verification failed: user count mismatch');
  }
  if (parsed.counts.settings !== settings.length) {
    throw new Error('Backup verification failed: settings count mismatch');
  }

  return {
    filename,
    filePath,
    fileSize: stat.size,
    formattedSize: formatBytes(stat.size),
    checksum: payload.checksum,
    verified: true,
    ticketCount: tickets.length,
    userCount: users.length,
    settingsCount: settings.length,
    createdAt: payload.createdAt,
  };
}

/**
 * Restore a pre-reset JSON backup into the provided client/pool.
 * Restores departments → users → settings → tickets → counters (FK-safe order).
 */
async function restorePreResetBackup({ filePath, clientOrPool } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('restorePreResetBackup: backup file not found');
  }
  if (!clientOrPool || typeof clientOrPool.query !== 'function') {
    throw new Error('restorePreResetBackup: clientOrPool is required');
  }

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const data = parsed.data || {};
  const departments = data.departments || [];
  const users = data.users || [];
  const settings = data.system_settings || [];
  const tickets = data.tickets || [];
  const counters = data.counters || [];
  const dispensers = data.dispensers || [];
  const displays = data.displays || [];

  const client = typeof clientOrPool.connect === 'function'
    ? await clientOrPool.connect()
    : clientOrPool;
  const shouldRelease = client !== clientOrPool;

  const applyRows = async (table, rows) => {
    let applied = 0;
    for (const row of rows) {
      const packed = upsertSql(table, row);
      if (!packed) continue;
      await client.query(packed.sql, packed.values);
      applied += 1;
    }
    return applied;
  };

  try {
    await client.query('BEGIN');
    const restoredDepartments = await applyRows('departments', departments);
    const restoredUsers = await applyRows('users', users);
    const restoredSettings = await applyRows('system_settings', settings);
    const restoredDispensers = await applyRows('dispensers', dispensers);
    const restoredDisplays = await applyRows('displays', displays);
    const restoredTickets = await applyRows('tickets', tickets);

    // Counters: full upsert when possible, else limited status fields
    let restoredCounters = 0;
    for (const row of counters) {
      if (!row || !row.id) continue;
      try {
        const packed = upsertSql('counters', row);
        if (packed) {
          await client.query(packed.sql, packed.values);
          restoredCounters += 1;
          continue;
        }
      } catch (_) {
        await client.query(
          `UPDATE counters SET current_ticket_id = $1, status = $2, updated_at = NOW() WHERE id = $3`,
          [row.current_ticket_id || null, row.status || 'active', row.id]
        );
        restoredCounters += 1;
      }
    }

    await client.query('COMMIT');
    return {
      success: true,
      restoredTickets,
      restoredUsers,
      restoredSettings,
      restoredCounters,
      restoredDepartments,
      restoredDispensers,
      restoredDisplays,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    if (shouldRelease && typeof client.release === 'function') client.release();
  }
}

module.exports = {
  createAndVerifyPreResetBackup,
  restorePreResetBackup,
  getBackupDirectory,
  calculateChecksum,
  formatBytes,
};
