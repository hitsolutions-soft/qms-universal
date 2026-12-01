const fs = require('fs');
const path = require('path');

/**
 * Database Migrator for Local PostgreSQL.
 *
 * Tracks applied migrations in a `schema_migrations` table.
 * Applies pending migrations in filename order.
 * Each migration runs in its own transaction.
 */
class Migrator {
  /**
   * @param {import('pg').Pool} pool — pg connection pool
   * @param {string} migrationsDir — absolute path to migrations directory
   */
  constructor(pool, migrationsDir) {
    this._pool = pool;
    this._migrationsDir = migrationsDir || path.join(__dirname, '..', 'db', 'migrations');
  }

  /**
   * Ensure the schema_migrations tracking table exists.
   */
  async _ensureTrackingTable() {
    await this._pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        checksum TEXT
      );
    `);
  }

  /**
   * Get list of already-applied migration filenames.
   * @returns {Promise<Set<string>>}
   */
  async _getAppliedMigrations() {
    const { rows } = await this._pool.query(
      'SELECT filename FROM schema_migrations ORDER BY filename'
    );
    return new Set(rows.map(r => r.filename));
  }

  /**
   * Get list of migration files from the migrations directory.
   * @returns {string[]} sorted filenames
   */
  _getMigrationFiles() {
    if (!fs.existsSync(this._migrationsDir)) {
      console.warn(`⚠️ Migrator: Migrations directory not found: ${this._migrationsDir}`);
      return [];
    }

    return fs
      .readdirSync(this._migrationsDir)
      .filter(f => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
      .sort();
  }

  /**
   * Simple checksum for migration content.
   */
  _checksum(content) {
    const crypto = require('crypto');
    return crypto.createHash('md5').update(content).digest('hex');
  }

  /**
   * Run all pending migrations.
   * @returns {Promise<{applied: string[], errors: Array<{file: string, error: string}>}>}
   */
  async migrate() {
    await this._ensureTrackingTable();

    const applied = await this._getAppliedMigrations();
    const files = this._getMigrationFiles();
    const pending = files.filter(f => !applied.has(f));

    if (pending.length === 0) {
      console.log('✅ Migrator: Database schema is up to date');
      return { applied: [], errors: [] };
    }

    console.log(`🔄 Migrator: ${pending.length} pending migration(s) to apply...`);

    const results = { applied: [], errors: [] };

    for (const filename of pending) {
      const filePath = path.join(this._migrationsDir, filename);
      const sql = fs.readFileSync(filePath, 'utf8');
      const checksum = this._checksum(sql);

      const client = await this._pool.connect();
      try {
        console.log(`  📄 Applying: ${filename}`);
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, checksum]
        );
        await client.query('COMMIT');
        results.applied.push(filename);
        console.log(`  ✅ Applied: ${filename}`);
      } catch (err) {
        await client.query('ROLLBACK');
        const errorMsg = `Migration ${filename} failed: ${err.message}`;
        console.error(`  ❌ ${errorMsg}`);
        results.errors.push({ file: filename, error: err.message });
        // Stop on first error — subsequent migrations may depend on this one
        break;
      } finally {
        client.release();
      }
    }

    if (results.errors.length === 0) {
      console.log(`✅ Migrator: Successfully applied ${results.applied.length} migration(s)`);
    } else {
      console.error(`❌ Migrator: ${results.errors.length} migration(s) failed. ${results.applied.length} applied before failure.`);
    }

    return results;
  }

  /**
   * Get current migration status.
   */
  async getStatus() {
    await this._ensureTrackingTable();
    const applied = await this._getAppliedMigrations();
    const files = this._getMigrationFiles();
    const pending = files.filter(f => !applied.has(f));

    return {
      totalFiles: files.length,
      applied: applied.size,
      pending: pending.length,
      pendingFiles: pending,
      appliedFiles: [...applied],
    };
  }
}

module.exports = Migrator;
