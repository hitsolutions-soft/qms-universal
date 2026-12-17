'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  MIGRATION_ADVISORY_LOCK_KEY,
  SYNC_OUTBOX_SEQUENCE_MIGRATION,
  DEFAULT_ONLINE_OPTIONS,
  MigrationStepError,
  getOnlineStep,
  getRequirements
} = require('./onlineMigrationSteps');

/**
 * Explicit allowlist of superseded migration file checksums that remain schema-compatible
 * with an updated migration file (e.g. Revision 1 of Migration 054 on branches upgraded
 * before the Phase 3A online-safe redesign).
 */
const COMPATIBLE_LEGACY_CHECKSUMS = Object.freeze({
  // Earlier v1 (HitzQMS-IBCC-Peshawar 1.0.x) revision of the seed migration, found applied on a real
  // v1 Main Server database (2026-09-19). Seed data only (roles, default hospital, settings); every
  // later migration is identical, so the applied database is schema-compatible with the current file.
  '005_seed_data.sql': Object.freeze([
    '77441aa37fd0bd1146aecf5142cc4f76'
  ]),
  [SYNC_OUTBOX_SEQUENCE_MIGRATION]: Object.freeze([
    '678c56f344b927c03d58c07b5830a954', // Revision 1 (LF)
    '152aca3498306f483fe1b56854eb47bb'  // Revision 1 (CRLF)
  ])
});

const FATAL_MIGRATION_CODES = Object.freeze(new Set([
  'UNSUPPORTED_NEWER_MIGRATIONS',
  'MIGRATION_CHECKSUM_MISMATCH',
  'MIGRATION_PRIVILEGE_ERROR',
  'MIGRATION_STATE_MISSING'
]));

const DEFAULT_MIGRATOR_OPTIONS = Object.freeze({
  advisoryLockKey: MIGRATION_ADVISORY_LOCK_KEY,
  advisoryLockTimeoutMs: 0,           // Wait for competing migrator without hitting 30 s app timeout
  migrationStatementTimeoutMs: 0,     // Dedicated migration timeout (never inherit 30 s app pool timeout)
  lockTimeoutMs: 10000,               // Bounded lock timeout for DDL inside SQL migrations
  inlineRowThreshold: 20000,          // Rows <= threshold complete 054 inline; larger tables run online
  verifyChecksums: true,
  rejectUnknownMigrations: true,
  verifyPrivileges: true,
  onlineOptions: DEFAULT_ONLINE_OPTIONS
});

/**
 * Database Migrator for Local PostgreSQL.
 *
 * Guarantees:
 * 1. Serialized via a PostgreSQL session advisory lock (`pg_advisory_lock`) so concurrent
 *    backend processes or installer hooks never race on DDL or `schema_migrations`.
 * 2. Dedicated timeout handling: captures and restores the pooled client's `statement_timeout`
 *    and `lock_timeout`, never letting the normal 30 s application query timeout abort a
 *    migration or leaving dirty session settings on a returned pool client.
 * 3. Checksum verification for every applied migration (with an explicit allowlist for
 *    compatible legacy revisions) and refusal to start when the database contains newer or
 *    unknown migrations not present in this application build.
 * 4. Ownership & privilege preflight verification under the actual connecting database role
 *    before running DDL.
 * 5. Resumable online (non-transactional) migration steps (bounded backfill batches,
 *    `CREATE INDEX CONCURRENTLY`, non-blocking constraint validation/promotion) that recover
 *    cleanly across crashes and restarts.
 */
class Migrator {
  /**
   * @param {import('pg').Pool} pool — pg connection pool
   * @param {string} [migrationsDir] — absolute path to migrations directory
   * @param {object} [options] — optional migrator configuration overrides
   */
  constructor(pool, migrationsDir, options = {}) {
    this._pool = pool;
    this._migrationsDir = migrationsDir || path.join(__dirname, '..', 'db', 'migrations');
    const mergedOnline = {
      ...DEFAULT_ONLINE_OPTIONS,
      ...(options && options.onlineOptions ? options.onlineOptions : {})
    };
    this._options = {
      ...DEFAULT_MIGRATOR_OPTIONS,
      ...(options || {}),
      onlineOptions: mergedOnline
    };
    this._logger = (options && options.logger) || console;
    this._onProgress = typeof (options && options.onProgress) === 'function'
      ? options.onProgress
      : () => {};
    this._failpoints = (options && options.failpoints) || {};
  }

  _log(msg) {
    if (this._logger && typeof this._logger.log === 'function') this._logger.log(msg);
  }

  _warn(msg) {
    if (this._logger && typeof this._logger.warn === 'function') this._logger.warn(msg);
  }

  _error(msg) {
    if (this._logger && typeof this._logger.error === 'function') this._logger.error(msg);
  }

  /**
   * Ensure the schema_migrations tracking table exists.
   * Accepts an optional dedicated client (preferred inside the advisory lock).
   */
  async _ensureTrackingTable(executor = this._pool) {
    const { rows } = await executor.query(`SELECT to_regclass('public.schema_migrations') AS oid`);
    if (rows && rows[0] && rows[0].oid) {
      return;
    }
    try {
      await executor.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id SERIAL PRIMARY KEY,
          filename TEXT NOT NULL UNIQUE,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          checksum TEXT
        );
      `);
    } catch (err) {
      if (err && err.code === '42501') {
        throw new MigrationStepError(
          `Insufficient database privileges to create schema_migrations: ${err.message}`,
          'MIGRATION_PRIVILEGE_ERROR'
        );
      }
      throw err;
    }
  }

  /**
   * Get already-applied migration rows (filename + checksum).
   * @returns {Promise<Array<{filename: string, checksum: string|null}>>}
   */
  async _getAppliedMigrationRows(executor = this._pool) {
    const { rows } = await executor.query(
      'SELECT filename, checksum FROM schema_migrations ORDER BY filename'
    );
    return rows.map((r) => ({ filename: r.filename, checksum: r.checksum || null }));
  }

  /**
   * Get list of already-applied migration filenames.
   * @returns {Promise<Set<string>>}
   */
  async _getAppliedMigrations(executor = this._pool) {
    const rows = await this._getAppliedMigrationRows(executor);
    return new Set(rows.map((r) => r.filename));
  }

  /**
   * Get list of migration files from the migrations directory.
   * @returns {string[]} sorted filenames
   */
  _getMigrationFiles() {
    if (!fs.existsSync(this._migrationsDir)) {
      this._warn(`⚠️ Migrator: Migrations directory not found: ${this._migrationsDir}`);
      return [];
    }

    return fs
      .readdirSync(this._migrationsDir)
      .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
      .sort();
  }

  /**
   * MD5 checksum for migration content (compatible with installer PowerShell & existing rows).
   */
  _checksum(content) {
    return crypto.createHash('md5').update(content).digest('hex');
  }

  /**
   * Return all accepted checksums for a migration file (raw, LF/CRLF normalized, plus explicit legacy revisions).
   */
  _acceptedChecksums(filename, content) {
    const accepted = new Set();
    accepted.add(this._checksum(content));
    const lf = content.replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    accepted.add(this._checksum(lf));
    accepted.add(this._checksum(crlf));
    const legacy = COMPATIBLE_LEGACY_CHECKSUMS[filename];
    if (Array.isArray(legacy)) {
      for (const h of legacy) accepted.add(h);
    }
    return accepted;
  }

  /**
   * Verify that the connecting PostgreSQL role has the ownership and schema privileges
   * required to execute the given migration (or its online step) before issuing DDL.
   */
  async _verifyPrivileges(client, filename) {
    if (!this._options.verifyPrivileges) return;
    const req = getRequirements(filename);
    if (!req) return;

    const { rows: [roleInfo] } = await client.query(`
      SELECT
        current_user AS current_role,
        COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), FALSE) AS is_superuser,
        has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public
    `);

    if (!roleInfo) {
      throw new MigrationStepError(
        `Unable to determine current PostgreSQL role before applying ${filename}`,
        'MIGRATION_PRIVILEGE_ERROR',
        { file: filename }
      );
    }

    if (roleInfo.is_superuser) return;

    const issues = [];
    if (req.schemaCreate && !roleInfo.can_create_public) {
      issues.push(`role "${roleInfo.current_role}" lacks CREATE privilege on schema "public"`);
    }

    for (const tableName of (req.ownedTables || [])) {
      const { rows } = await client.query(
        `SELECT pg_get_userbyid(c.relowner) AS owner,
                pg_has_role(current_user, c.relowner, 'MEMBER') AS can_alter
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = $1`,
        [tableName]
      );
      if (rows[0] && !rows[0].can_alter) {
        issues.push(`table "public.${tableName}" is owned by "${rows[0].owner}" (current role: "${roleInfo.current_role}")`);
      }
    }

    for (const fnName of (req.ownedFunctions || [])) {
      const { rows } = await client.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner,
                pg_has_role(current_user, p.proowner, 'MEMBER') AS can_alter
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = $1`,
        [fnName]
      );
      for (const r of rows) {
        if (!r.can_alter) {
          issues.push(`function "public.${fnName}" is owned by "${r.owner}" (current role: "${roleInfo.current_role}")`);
          break;
        }
      }
    }

    if (issues.length > 0) {
      throw new MigrationStepError(
        `Insufficient database ownership/privileges to run ${filename} as role "${roleInfo.current_role}": ${issues.join('; ')}. ` +
          `Transfer object ownership to "${roleInfo.current_role}" or run the database installer repair before retrying.`,
        'MIGRATION_PRIVILEGE_ERROR',
        { file: filename, role: roleInfo.current_role, issues }
      );
    }
  }

  /**
   * Parse leading numeric migration prefix (e.g. '055_sync_watermark_reconciliation.sql' -> 55).
   */
  static extractMigrationNumber(filename) {
    if (!filename || typeof filename !== 'string') return null;
    const m = String(filename).trim().match(/^(\d+)_/);
    return m ? parseInt(m[1], 10) : null;
  }

  /**
   * Compute highest migration filename and numeric prefix from a list of filenames.
   */
  static getHighestMigrationInfo(filenames) {
    let bestFile = null;
    let bestNum = 0;
    for (const f of (filenames || [])) {
      const n = Migrator.extractMigrationNumber(f);
      if (n !== null && (n > bestNum || (n === bestNum && (!bestFile || f > bestFile)))) {
        bestNum = n;
        bestFile = f;
      }
    }
    return { file: bestFile, number: bestNum };
  }

  /**
   * Verify applied migrations against disk:
   *  1. Refuse if the database contains newer/unknown migrations missing from this build
   *     or if the DB's highest applied migration number exceeds this build's highest supported migration.
   *  2. Refuse if any applied migration checksum differs from the file on disk (outside allowlist).
   */
  _verifySchemaCompatibility(appliedRows, files) {
    const fileSet = new Set(files);
    const highestSupported = Migrator.getHighestMigrationInfo(files);
    const highestApplied = Migrator.getHighestMigrationInfo(appliedRows.map((r) => r.filename));

    if (this._options.rejectUnknownMigrations) {
      const unknown = appliedRows
        .filter((r) => !fileSet.has(r.filename))
        .map((r) => r.filename);
      const exceedsHighestSupported = highestApplied.number > highestSupported.number;
      if (unknown.length > 0 || exceedsHighestSupported) {
        const offending = unknown.length > 0 ? unknown : [highestApplied.file];
        return {
          ok: false,
          fatalCode: 'UNSUPPORTED_NEWER_MIGRATIONS',
          unknownMigrations: offending,
          highestApplied,
          highestSupported,
          error: {
            file: offending[0],
            code: 'UNSUPPORTED_NEWER_MIGRATIONS',
            fatal: true,
            error: `Database schema (highest applied: ${highestApplied.file || 'none'} [#${highestApplied.number}]) is newer than this application build (highest supported: ${highestSupported.file || 'none'} [#${highestSupported.number}]). Unsupported migration(s): ${offending.join(', ')}. Upgrade the application before starting.`
          }
        };
      }
    }

    if (this._options.verifyChecksums) {
      const mismatches = [];
      for (const row of appliedRows) {
        if (!fileSet.has(row.filename) || !row.checksum) continue;
        const filePath = path.join(this._migrationsDir, row.filename);
        const sql = fs.readFileSync(filePath, 'utf8');
        const accepted = this._acceptedChecksums(row.filename, sql);
        if (!accepted.has(row.checksum)) {
          mismatches.push({
            file: row.filename,
            recorded: row.checksum,
            expected: this._checksum(sql)
          });
        }
      }

      if (mismatches.length > 0) {
        const summary = mismatches
          .map((m) => `${m.file} (db=${m.recorded}, disk=${m.expected})`)
          .join(', ');
        return {
          ok: false,
          fatalCode: 'MIGRATION_CHECKSUM_MISMATCH',
          checksumMismatches: mismatches,
          error: {
            file: mismatches[0].file,
            code: 'MIGRATION_CHECKSUM_MISMATCH',
            fatal: true,
            error: `Migration checksum mismatch detected for already-applied migration(s): ${summary}. Refusing to proceed with modified migration history.`
          }
        };
      }
    }

    return { ok: true, highestApplied, highestSupported };
  }

  /**
   * Execute an online (non-transactional) migration step using the dedicated advisory-locked client.
   */
  async _runOnlineStep(client, filename, step) {
    const failpoint = (name, arg) => {
      const hook = this._failpoints && this._failpoints[name];
      if (typeof hook === 'function') {
        hook(arg);
      }
    };
    const ctx = {
      client,
      log: (msg) => this._log(msg),
      options: this._options.onlineOptions,
      onProgress: (ev) => this._onProgress(ev),
      failpoint
    };
    return step.run(ctx);
  }

  async _setSessionConfig(client, name, value) {
    await client.query('SELECT set_config($1, $2, false)', [name, String(value)]);
  }

  async _acquireAdvisoryLock(client) {
    const key = String(this._options.advisoryLockKey);
    const timeoutMs = Math.max(0, Math.trunc(Number(this._options.advisoryLockTimeoutMs) || 0));
    const started = Date.now();
    let delayMs = 75;

    // Use non-blocking pg_try_advisory_lock + JS sleep instead of blocking pg_advisory_lock.
    // A blocked SELECT pg_advisory_lock keeps a PostgreSQL virtualxid open, which deadlocks
    // (40P01) against CREATE INDEX CONCURRENTLY's WaitForLockers in the lock holder!
    for (;;) {
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [key]);
      if (rows && rows[0] && rows[0].acquired) {
        return;
      }
      if (timeoutMs > 0 && (Date.now() - started) >= timeoutMs) {
        throw new MigrationStepError(
          `Timed out after ${timeoutMs}ms waiting for migration advisory lock (${key})`,
          'MIGRATION_LOCK_TIMEOUT'
        );
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(250, Math.round(delayMs * 1.5));
    }
  }

  /**
   * Run all pending migrations and resume any incomplete online migration steps.
   * @returns {Promise<{applied: string[], errors: Array<{file: string, error: string, code?: string, fatal?: boolean}>, onlineSteps: Array<object>, fatalCode: string|null}>}
   */
  async migrate() {
    const results = {
      applied: [],
      errors: [],
      onlineSteps: [],
      fatalCode: null
    };

    const client = await this._pool.connect();
    let origStatementTimeout = null;
    let origLockTimeout = null;
    let advisoryLocked = false;
    let destroyClient = false;

    try {
      // Capture inherited session timeouts so we can faithfully restore them before returning
      // the client to the application pool (and NEVER inherit the 30 s app statement timeout).
      const { rows: [stRow] } = await client.query('SHOW statement_timeout');
      const { rows: [ltRow] } = await client.query('SHOW lock_timeout');
      origStatementTimeout = stRow ? stRow.statement_timeout : '0';
      origLockTimeout = ltRow ? ltRow.lock_timeout : '0';

      await this._setSessionConfig(client, 'statement_timeout', 0);
      await this._setSessionConfig(client, 'lock_timeout', 0);

      // Serialize all competing migrators with a non-blocking PostgreSQL session advisory lock loop.
      await this._acquireAdvisoryLock(client);
      advisoryLocked = true;

      // Apply dedicated migration timeouts now that the advisory lock is held.
      const migStmtMs = Math.max(0, Math.trunc(Number(this._options.migrationStatementTimeoutMs) || 0));
      const migLockMs = Math.max(0, Math.trunc(Number(this._options.lockTimeoutMs) || 0));
      await this._setSessionConfig(client, 'statement_timeout', migStmtMs);
      await this._setSessionConfig(client, 'lock_timeout', migLockMs);

      await this._ensureTrackingTable(client);

      const appliedRows = await this._getAppliedMigrationRows(client);
      const appliedSet = new Set(appliedRows.map((r) => r.filename));
      const files = this._getMigrationFiles();
      const highestSupported = Migrator.getHighestMigrationInfo(files);
      const highestAppliedInitial = Migrator.getHighestMigrationInfo(appliedRows.map((r) => r.filename));
      results.highestSupportedMigration = highestSupported.file;
      results.highestSupportedNumber = highestSupported.number;
      results.highestAppliedMigration = highestAppliedInitial.file;
      results.highestAppliedNumber = highestAppliedInitial.number;

      // Refuse startup on unsupported newer DB migrations or tampered checksums.
      const compat = this._verifySchemaCompatibility(appliedRows, files);
      if (!compat.ok) {
        results.fatalCode = compat.fatalCode;
        if (compat.unknownMigrations) results.unknownMigrations = compat.unknownMigrations;
        if (compat.checksumMismatches) results.checksumMismatches = compat.checksumMismatches;
        results.errors.push(compat.error);
        this._error(`❌ Migrator: ${compat.error.error}`);
        return results;
      }

      const pendingFiles = files.filter((f) => !appliedSet.has(f));
      const incompleteOnlineFiles = [];
      for (const filename of files) {
        if (!appliedSet.has(filename)) continue;
        const step = getOnlineStep(filename);
        if (step && !(await step.isComplete(client))) {
          incompleteOnlineFiles.push(filename);
        }
      }

      if (pendingFiles.length === 0 && incompleteOnlineFiles.length === 0) {
        this._log('✅ Migrator: Database schema is up to date');
        return results;
      }

      if (pendingFiles.length > 0) {
        this._log(`🔄 Migrator: ${pendingFiles.length} pending migration(s) to apply...`);
      }
      if (incompleteOnlineFiles.length > 0) {
        this._log(`🔄 Migrator: ${incompleteOnlineFiles.length} interrupted online migration step(s) to resume...`);
      }

      // Process files in strict filename order so an incomplete online step finishes before
      // any later migration (e.g. 055) runs.
      for (const filename of files) {
        const isApplied = appliedSet.has(filename);
        const step = getOnlineStep(filename);

        if (isApplied) {
          if (!step || (await step.isComplete(client))) continue;

          try {
            await this._verifyPrivileges(client, filename);
            const stepReport = await this._runOnlineStep(client, filename, step);
            results.onlineSteps.push(stepReport);
          } catch (err) {
            const code = err && err.code ? String(err.code) : 'ONLINE_MIGRATION_FAILED';
            const fatal = FATAL_MIGRATION_CODES.has(code);
            if (fatal) results.fatalCode = code;
            this._error(`  ❌ Online migration step for ${filename} failed (${code}): ${err.message}`);
            results.errors.push({ file: filename, code, fatal, error: err.message });
            break;
          }
          continue;
        }

        // Pending SQL migration file
        const filePath = path.join(this._migrationsDir, filename);
        const sql = fs.readFileSync(filePath, 'utf8');
        const checksum = this._checksum(sql);

        try {
          await this._verifyPrivileges(client, filename);
        } catch (err) {
          const code = err && err.code ? String(err.code) : 'MIGRATION_PRIVILEGE_ERROR';
          results.fatalCode = code;
          this._error(`  ❌ ${err.message}`);
          results.errors.push({ file: filename, code, fatal: true, error: err.message });
          break;
        }

        let sqlCommitted = false;
        try {
          this._log(`  📄 Applying: ${filename}`);
          await this._setSessionConfig(client, 'statement_timeout', migStmtMs);
          await this._setSessionConfig(client, 'lock_timeout', migLockMs);

          await client.query('BEGIN');
          if (filename === SYNC_OUTBOX_SEQUENCE_MIGRATION) {
            const threshold = Math.max(0, Math.trunc(Number(this._options.inlineRowThreshold) || 0));
            await client.query(
              `SELECT set_config('qms.migration.inline_row_threshold', $1, true)`,
              [String(threshold)]
            );
          }
          await client.query(sql);
          await client.query(
            'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
            [filename, checksum]
          );
          await client.query('COMMIT');
          sqlCommitted = true;
          results.applied.push(filename);
          appliedSet.add(filename);
          this._log(`  ✅ Applied: ${filename}`);
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            destroyClient = true;
            this._error(`  ⚠️ Rollback failed after migration error on ${filename}: ${rollbackErr.message}`);
          }
          const isPrivilegeErr = err && String(err.code || '') === '42501';
          const code = isPrivilegeErr
            ? 'MIGRATION_PRIVILEGE_ERROR'
            : (err && err.code ? String(err.code) : 'MIGRATION_SQL_FAILED');
          const fatal = FATAL_MIGRATION_CODES.has(code);
          if (fatal) results.fatalCode = code;
          this._error(`  ❌ Migration ${filename} failed (${code}): ${err.message}`);
          results.errors.push({ file: filename, code, fatal, error: err.message });
          break;
        }

        // Run associated online step outside the transaction if the SQL fast-path deferred it.
        if (sqlCommitted && step && !(await step.isComplete(client))) {
          try {
            const stepReport = await this._runOnlineStep(client, filename, step);
            results.onlineSteps.push(stepReport);
          } catch (err) {
            const code = err && err.code ? String(err.code) : 'ONLINE_MIGRATION_FAILED';
            const fatal = FATAL_MIGRATION_CODES.has(code);
            if (fatal) results.fatalCode = code;
            this._error(`  ❌ Online migration step for ${filename} failed (${code}): ${err.message}`);
            results.errors.push({ file: filename, code, fatal, error: err.message });
            break;
          }
        }
      }

      const finalAppliedInfo = Migrator.getHighestMigrationInfo([...appliedSet]);
      results.highestAppliedMigration = finalAppliedInfo.file;
      results.highestAppliedNumber = finalAppliedInfo.number;

      if (results.errors.length === 0) {
        this._log(`✅ Migrator: Successfully applied ${results.applied.length} migration(s)`);
      } else {
        this._error(`❌ Migrator: ${results.errors.length} migration(s) failed. ${results.applied.length} applied before failure.`);
      }

      return results;
    } catch (err) {
      destroyClient = true;
      const code = err && err.code ? String(err.code) : 'MIGRATOR_ERROR';
      const fatal = FATAL_MIGRATION_CODES.has(code);
      if (fatal) results.fatalCode = code;
      this._error(`❌ Migrator error (${code}): ${err.message}`);
      results.errors.push({ file: null, code, fatal, error: err.message });
      return results;
    } finally {
      if (!destroyClient) {
        try {
          if (advisoryLocked) {
            await client.query('SELECT pg_advisory_unlock($1::bigint)', [String(this._options.advisoryLockKey)]);
          }
          if (origStatementTimeout !== null) {
            await this._setSessionConfig(client, 'statement_timeout', origStatementTimeout);
          }
          if (origLockTimeout !== null) {
            await this._setSessionConfig(client, 'lock_timeout', origLockTimeout);
          }
        } catch (cleanupErr) {
          destroyClient = true;
          this._warn(`⚠️ Migrator: failed to restore session settings/unlock (${cleanupErr.message}); destroying pooled client`);
        }
      }
      client.release(destroyClient);
    }
  }

  /**
   * Get current migration status (including unknown newer migrations and incomplete online steps).
   */
  async getStatus() {
    await this._ensureTrackingTable();
    const appliedRows = await this._getAppliedMigrationRows();
    const applied = new Set(appliedRows.map((r) => r.filename));
    const files = this._getMigrationFiles();
    const fileSet = new Set(files);
    const pending = files.filter((f) => !applied.has(f));
    const unknownApplied = appliedRows
      .filter((r) => !fileSet.has(r.filename))
      .map((r) => r.filename);

    const pendingOnlineSteps = [];
    for (const filename of files) {
      if (!applied.has(filename)) continue;
      const step = getOnlineStep(filename);
      if (step && !(await step.isComplete(this._pool))) {
        pendingOnlineSteps.push(filename);
      }
    }

    const highestSupported = Migrator.getHighestMigrationInfo(files);
    const highestApplied = Migrator.getHighestMigrationInfo([...applied]);

    return {
      totalFiles: files.length,
      applied: applied.size,
      pending: pending.length,
      pendingFiles: pending,
      appliedFiles: [...applied],
      unknownApplied,
      pendingOnlineSteps,
      highestSupportedMigration: highestSupported.file,
      highestSupportedNumber: highestSupported.number,
      highestAppliedMigration: highestApplied.file,
      highestAppliedNumber: highestApplied.number,
      isCompatible: unknownApplied.length === 0 && highestApplied.number <= highestSupported.number
    };
  }
}

Migrator.COMPATIBLE_LEGACY_CHECKSUMS = COMPATIBLE_LEGACY_CHECKSUMS;
Migrator.FATAL_MIGRATION_CODES = FATAL_MIGRATION_CODES;
Migrator.MIGRATION_ADVISORY_LOCK_KEY = MIGRATION_ADVISORY_LOCK_KEY;

module.exports = Migrator;
