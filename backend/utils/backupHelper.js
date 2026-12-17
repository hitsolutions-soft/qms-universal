'use strict';

/**
 * Pre-reset / maintenance backup helper.
 * Isolated Peshawar development writes only under QMS_RUNTIME_ROOT/backups.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Migrator = require('../db/migrator');

function getAppPackageVersion() {
  try {
    const pkg = require(path.join(__dirname, '..', '..', 'package.json'));
    return pkg && pkg.version ? String(pkg.version) : null;
  } catch (_) {
    return null;
  }
}

async function readDatabaseSchemaMetadata(conn, migrationsDir = null) {
  const migrator = new Migrator(conn, migrationsDir || undefined);
  const buildFiles = migrator._getMigrationFiles();
  const buildHighest = Migrator.getHighestMigrationInfo(buildFiles);

  let appliedFiles = [];
  let hasSchemaMigrations = false;
  if (conn && typeof conn.query === 'function') {
    try {
      const regRes = await conn.query(`SELECT to_regclass('public.schema_migrations') AS oid`);
      hasSchemaMigrations = Boolean(regRes && regRes.rows && regRes.rows[0] && regRes.rows[0].oid);
      if (hasSchemaMigrations) {
        const res = await conn.query('SELECT filename FROM public.schema_migrations ORDER BY filename');
        appliedFiles = (res.rows || []).map((r) => r.filename);
      }
    } catch (_) {
      // Non-fatal on mocked connections without pg_catalog
    }
  }
  const dbHighest = Migrator.getHighestMigrationInfo(appliedFiles);
  return {
    appVersion: getAppPackageVersion(),
    hasSchemaMigrations,
    appliedMigrationsCount: appliedFiles.length,
    highestAppliedMigration: dbHighest.file,
    highestAppliedMigrationNumber: dbHighest.number,
    highestSupportedMigration: buildHighest.file,
    highestSupportedMigrationNumber: buildHighest.number
  };
}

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

const ALLOWED_RESTORE_TABLES = Object.freeze(new Set([
  'departments',
  'users',
  'system_settings',
  'dispensers',
  'displays',
  'tickets',
  'counters',
  'temporary_call_requests'
]));

const SAFE_SQL_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;

const FORBIDDEN_BACKUP_ROOTS_WIN = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata\\microsoft',
  'c:\\system volume information'
];

function validateCustomBackupPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    const err = new Error('Backup path must be a non-empty string.');
    err.status = 400;
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) {
    const err = new Error('Backup path contains forbidden traversal or control characters.');
    err.status = 400;
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  const resolved = path.resolve(trimmed);
  if (process.platform === 'win32') {
    const lower = resolved.toLowerCase();
    // Reject drive roots (e.g. C:\) and sensitive OS directories
    if (/^[a-z]:\\?$/.test(lower)) {
      const err = new Error('Drive root cannot be used as a backup directory.');
      err.status = 400;
      err.code = 'INVALID_BACKUP_PATH';
      throw err;
    }
    for (const forbidden of FORBIDDEN_BACKUP_ROOTS_WIN) {
      if (lower === forbidden || lower.startsWith(forbidden + '\\')) {
        const err = new Error('System directories cannot be used as a backup directory.');
        err.status = 400;
        err.code = 'INVALID_BACKUP_PATH';
        throw err;
      }
    }
  } else if (['/', '/etc', '/bin', '/sbin', '/usr', '/var', '/proc', '/sys'].some((p) => resolved === p || (p !== '/' && resolved.startsWith(p + '/')))) {
    const err = new Error('System directories cannot be used as a backup directory.');
    err.status = 400;
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  return resolved;
}

async function getBackupDirectory(dal) {
  if (process.env.TEST_BACKUP_DIR) {
    if (!fs.existsSync(process.env.TEST_BACKUP_DIR)) {
      fs.mkdirSync(process.env.TEST_BACKUP_DIR, { recursive: true });
    }
    return process.env.TEST_BACKUP_DIR;
  }

  if (process.env.QMS_PESHAWAR_DEV === '1' || process.env.QMS_LAHORE_DEV === '1') {
    if (!process.env.QMS_RUNTIME_ROOT) {
      throw new Error('Isolated dev mode requires QMS_RUNTIME_ROOT for backup isolation.');
    }
    const dir = path.join(process.env.QMS_RUNTIME_ROOT, 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  try {
    if (dal && typeof dal.getSystemSettings === 'function') {
      const settings = await dal.getSystemSettings();
      if (settings?.backupSettings?.customPath) {
        const customPath = validateCustomBackupPath(String(settings.backupSettings.customPath));
        if (!fs.existsSync(customPath)) {
          try { fs.mkdirSync(customPath, { recursive: true }); } catch (_) {}
        }
        if (fs.existsSync(customPath) && fs.statSync(customPath).isDirectory()) {
          return customPath;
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
  if (!ALLOWED_RESTORE_TABLES.has(table)) {
    const err = new Error(`Restore rejected: table '${String(table)}' is not in the restore allowlist.`);
    err.status = 400;
    err.code = 'INVALID_RESTORE_TABLE';
    throw err;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return null;
  }
  const cols = Object.keys(row);
  if (!cols.length) return null;
  for (const col of cols) {
    if (!SAFE_SQL_IDENTIFIER_REGEX.test(col)) {
      const err = new Error(`Restore rejected: invalid column identifier '${col}' for table '${table}'.`);
      err.status = 400;
      err.code = 'INVALID_RESTORE_COLUMN';
      throw err;
    }
  }
  const quotedCols = cols.map((c) => `"${c}"`);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const updates = cols.filter((c) => c !== 'id').map((c) => `"${c}"=EXCLUDED."${c}"`).join(', ');
  const sql = updates
    ? `INSERT INTO "${table}" (${quotedCols.join(', ')}) VALUES (${placeholders}) ON CONFLICT ("id") DO UPDATE SET ${updates}`
    : `INSERT INTO "${table}" (${quotedCols.join(', ')}) VALUES (${placeholders}) ON CONFLICT ("id") DO NOTHING`;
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

  const schemaMetadata = await readDatabaseSchemaMetadata(conn);

  const payload = {
    type: 'pre_reset_backup',
    version: 2,
    createdAt: new Date().toISOString(),
    createdBy: adminUser || null,
    schemaMetadata: {
      appVersion: schemaMetadata.appVersion,
      appliedMigrationsCount: schemaMetadata.appliedMigrationsCount,
      highestAppliedMigration: schemaMetadata.highestAppliedMigration,
      highestAppliedMigrationNumber: schemaMetadata.highestAppliedMigrationNumber
    },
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
  payload.envelopeChecksum = calculateChecksum({
    type: payload.type,
    version: payload.version,
    createdAt: payload.createdAt,
    counts: payload.counts,
    schemaMetadata: payload.schemaMetadata,
    checksum: payload.checksum,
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
    envelopeChecksum: payload.envelopeChecksum,
    schemaMetadata: payload.schemaMetadata,
    verified: true,
    ticketCount: tickets.length,
    userCount: users.length,
    settingsCount: settings.length,
    createdAt: payload.createdAt,
  };
}

/**
 * Verify a pre-reset JSON backup archive without mutating database state.
 * Validates file readability, checksums (payload + envelope), table allowlist,
 * row count consistency, and schema/build compatibility against the target DB.
 */
async function verifyBackupFile({ filePath, clientOrPool = null, migrationsDir = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    const err = new Error('Backup verification failed: backup file not found');
    err.status = 404;
    err.code = 'BACKUP_NOT_FOUND';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    const err = new Error(`Backup verification failed: invalid JSON (${e.message})`);
    err.status = 400;
    err.code = 'BACKUP_INVALID_JSON';
    throw err;
  }

  if (!parsed || typeof parsed !== 'object' || !parsed.data || typeof parsed.data !== 'object') {
    const err = new Error('Backup verification failed: missing backup data section');
    err.status = 400;
    err.code = 'BACKUP_INVALID_STRUCTURE';
    throw err;
  }

  if (parsed.checksum) {
    const expectedChecksum = calculateChecksum({
      counts: parsed.counts,
      data: parsed.data,
      createdAt: parsed.createdAt,
    });
    if (parsed.checksum !== expectedChecksum) {
      const err = new Error('Backup restore rejected: file integrity checksum mismatch.');
      err.status = 400;
      err.code = 'BACKUP_CHECKSUM_MISMATCH';
      throw err;
    }
  }

  if (parsed.envelopeChecksum) {
    const expectedEnvChecksum = calculateChecksum({
      type: parsed.type,
      version: parsed.version,
      createdAt: parsed.createdAt,
      counts: parsed.counts,
      schemaMetadata: parsed.schemaMetadata,
      checksum: parsed.checksum,
    });
    if (parsed.envelopeChecksum !== expectedEnvChecksum) {
      const err = new Error('Backup restore rejected: metadata envelope checksum mismatch.');
      err.status = 400;
      err.code = 'BACKUP_CHECKSUM_MISMATCH';
      throw err;
    }
  }

  // Verify every table key in backup.data is allowlisted
  for (const tableKey of Object.keys(parsed.data)) {
    if (!ALLOWED_RESTORE_TABLES.has(tableKey)) {
      const err = new Error(`Restore rejected: table '${tableKey}' is not in the restore allowlist.`);
      err.status = 400;
      err.code = 'INVALID_RESTORE_TABLE';
      throw err;
    }
  }

  // Verify declared counts match actual data array lengths when counts are present
  if (parsed.counts && typeof parsed.counts === 'object') {
    const countMap = [
      ['departments', 'departments'],
      ['counters', 'counters'],
      ['tickets', 'tickets'],
      ['users', 'users'],
      ['temporaryCalls', 'temporary_call_requests'],
      ['dispensers', 'dispensers'],
      ['displays', 'displays'],
      ['settings', 'system_settings'],
    ];
    for (const [countKey, dataKey] of countMap) {
      if (typeof parsed.counts[countKey] === 'number' && Array.isArray(parsed.data[dataKey])) {
        if (parsed.counts[countKey] !== parsed.data[dataKey].length) {
          const err = new Error(`Backup verification failed: '${countKey}' count mismatch (declared=${parsed.counts[countKey]}, actual=${parsed.data[dataKey].length}).`);
          err.status = 400;
          err.code = 'BACKUP_COUNT_MISMATCH';
          throw err;
        }
      }
    }
  }

  // Schema & build compatibility check (prevent restoring a newer-schema backup into an older build/DB)
  const targetSchema = await readDatabaseSchemaMetadata(clientOrPool, migrationsDir);
  const backupSchema = parsed.schemaMetadata || null;
  const backupHighestNum = backupSchema && Number.isFinite(Number(backupSchema.highestAppliedMigrationNumber))
    ? Number(backupSchema.highestAppliedMigrationNumber)
    : 0;

  if (backupHighestNum > 0) {
    if (targetSchema.highestSupportedMigrationNumber > 0 && backupHighestNum > targetSchema.highestSupportedMigrationNumber) {
      const err = new Error(
        `Backup restore rejected: backup was created on schema migration #${backupHighestNum} (${backupSchema.highestAppliedMigration || 'unknown'}), ` +
        `which is newer than this application build (highest supported: #${targetSchema.highestSupportedMigrationNumber} ${targetSchema.highestSupportedMigration || ''}).`
      );
      err.status = 409;
      err.code = 'BACKUP_SCHEMA_INCOMPATIBLE';
      throw err;
    }
    if (targetSchema.hasSchemaMigrations && targetSchema.highestAppliedMigrationNumber > 0 && backupHighestNum > targetSchema.highestAppliedMigrationNumber) {
      const err = new Error(
        `Backup restore rejected: backup was created on schema migration #${backupHighestNum} (${backupSchema.highestAppliedMigration || 'unknown'}), ` +
        `which is newer than the target database's highest applied migration (#${targetSchema.highestAppliedMigrationNumber} ${targetSchema.highestAppliedMigration || ''}). ` +
        `Apply pending migrations before restoring.`
      );
      err.status = 409;
      err.code = 'BACKUP_SCHEMA_INCOMPATIBLE';
      throw err;
    }
  }

  return {
    verified: true,
    parsed,
    counts: parsed.counts || {},
    schemaMetadata: backupSchema,
    targetSchema
  };
}

/**
 * Restore a pre-reset JSON backup into the provided client/pool.
 * Verifies checksums and schema/build compatibility BEFORE starting the DB transaction.
 * Restores departments → users → settings → tickets → counters (FK-safe order).
 */
async function restorePreResetBackup({ filePath, clientOrPool, migrationsDir = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('restorePreResetBackup: backup file not found');
  }
  if (!clientOrPool || typeof clientOrPool.query !== 'function') {
    throw new Error('restorePreResetBackup: clientOrPool is required');
  }

  const verification = await verifyBackupFile({ filePath, clientOrPool, migrationsDir });
  const parsed = verification.parsed;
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

    // Counters: full upsert when possible, else limited status fields via SAVEPOINT so transaction stays healthy
    let restoredCounters = 0;
    for (const row of counters) {
      if (!row || !row.id) continue;
      await client.query('SAVEPOINT counter_upsert_sp');
      try {
        const packed = upsertSql('counters', row);
        if (packed) {
          await client.query(packed.sql, packed.values);
          await client.query('RELEASE SAVEPOINT counter_upsert_sp');
          restoredCounters += 1;
          continue;
        }
        await client.query('RELEASE SAVEPOINT counter_upsert_sp');
      } catch (upsertErr) {
        await client.query('ROLLBACK TO SAVEPOINT counter_upsert_sp');
        await client.query('RELEASE SAVEPOINT counter_upsert_sp');
        if (upsertErr.code === 'INVALID_RESTORE_COLUMN' || upsertErr.code === 'INVALID_RESTORE_TABLE') {
          throw upsertErr;
        }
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
  verifyBackupFile,
  restorePreResetBackup,
  readDatabaseSchemaMetadata,
  getBackupDirectory,
  validateCustomBackupPath,
  upsertSql,
  calculateChecksum,
  formatBytes,
};
