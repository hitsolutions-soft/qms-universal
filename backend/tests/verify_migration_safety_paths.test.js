const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const Migrator = require('../db/migrator');

// Load isolated credentials (prefer explicit LOCAL_PG_* env overrides for ephemeral test clusters)
function getDbCredentials() {
  if (process.env.LOCAL_PG_PORT || process.env.LOCAL_PG_USER || process.env.LOCAL_PG_HOST) {
    return {
      host: process.env.LOCAL_PG_HOST || '127.0.0.1',
      port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
      user: process.env.LOCAL_PG_USER || 'qms_app',
      password: process.env.LOCAL_PG_PASSWORD !== undefined ? process.env.LOCAL_PG_PASSWORD : ''
    };
  }
  const candidatePaths = [
    path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'),
    path.join(__dirname, '..', 'data', 'pg-credentials.json')
  ];
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  }
  return {
    host: '127.0.0.1',
    port: 5433,
    user: 'qms_app',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

async function runMigrationSafetyTests() {
  console.log('================================================================');
  console.log('🧪 VERIFYING MIGRATION SAFETY: FRESH INSTALLATION & UPGRADE PATHS');
  console.log('================================================================\n');

  const creds = getDbCredentials();
  const rootPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    database: 'postgres',
    user: creds.user || 'qms_app',
    password: creds.password
  });

  const FRESH_DB = 'hospital_qms_mig_fresh';
  const UPGRADE_DB = 'hospital_qms_mig_upgrade';

  try {
    // -------------------------------------------------------------
    // PART 1: FRESH INSTALLATION PATH
    // -------------------------------------------------------------
    console.log('📦 [PART 1] Verifying Fresh Installation Path...');
    await rootPool.query(`DROP DATABASE IF EXISTS ${FRESH_DB};`);
    await rootPool.query(`CREATE DATABASE ${FRESH_DB};`);
    console.log(`  ✓ Created isolated fresh database: ${FRESH_DB}`);

    const freshPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      database: FRESH_DB,
      user: creds.user || 'qms_app',
      password: creds.password
    });

    const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
    const freshMigrator = new Migrator(freshPool, migrationsDir);

    const totalMigrationsCount = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
      .length;

    const freshStatusBefore = await freshMigrator.getStatus();
    console.log(`  ✓ Initial state: 0 applied, ${freshStatusBefore.pending} pending`);
    if (freshStatusBefore.pending !== totalMigrationsCount) {
      throw new Error(`Expected exactly ${totalMigrationsCount} migrations pending for fresh install, got ${freshStatusBefore.pending}`);
    }

    const freshResult = await freshMigrator.migrate();
    if (freshResult.errors.length > 0) {
      throw new Error(`Fresh migration failed: ${JSON.stringify(freshResult.errors)}`);
    }
    console.log(`  ✓ Successfully applied all ${freshResult.applied.length} migrations on fresh database`);

    // Verify 020 checksum
    const { rows: mig020Row } = await freshPool.query(
      "SELECT filename, checksum FROM schema_migrations WHERE filename = '020_ticket_reset_and_maintenance.sql'"
    );
    if (mig020Row.length === 0) {
      throw new Error('Migration 020 not found in schema_migrations');
    }
    const EXPECTED_020_CHECKSUM = '6067799df08cd9a0ebd3ed2dc2ba7906';
    if (mig020Row[0].checksum !== EXPECTED_020_CHECKSUM) {
      throw new Error(`020 checksum mismatch! Expected ${EXPECTED_020_CHECKSUM}, got ${mig020Row[0].checksum}`);
    }
    console.log(`  ✓ Migration 020 checksum matches authoritative checksum: ${mig020Row[0].checksum}`);

    // Verify 021 is present
    const { rows: mig021Row } = await freshPool.query(
      "SELECT filename, checksum FROM schema_migrations WHERE filename = '021_queue_maintenance_operations.sql'"
    );
    if (mig021Row.length === 0) {
      throw new Error('Migration 021 not found in schema_migrations');
    }
    console.log(`  ✓ Migration 021 registered in schema_migrations with checksum: ${mig021Row[0].checksum}`);

    // Verify 022 is present
    const { rows: mig022Row } = await freshPool.query(
      "SELECT filename, checksum FROM schema_migrations WHERE filename = '022_cloud_ticket_reset_boundary.sql'"
    );
    if (mig022Row.length === 0) {
      throw new Error('Migration 022 not found in schema_migrations');
    }
    const EXPECTED_022_CHECKSUM = 'ce05aff5763e13b9f8a9ba699f5f6b6b';
    if (mig022Row[0].checksum !== EXPECTED_022_CHECKSUM) {
      throw new Error(`022 checksum mismatch! Expected ${EXPECTED_022_CHECKSUM}, got ${mig022Row[0].checksum}`);
    }
    console.log(`  ✓ Migration 022 checksum matches authoritative checksum: ${mig022Row[0].checksum}`);

    // Verify functions and tables exist
    const { rows: tblCheck } = await freshPool.query(`
      SELECT table_name FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_name IN ('ticket_reset_idempotency', 'queue_maintenance_state', 'schema_migrations', 'branch_reset_boundaries');
    `);
    if (tblCheck.length !== 4) {
      throw new Error(`Expected 4 maintenance tables, found ${tblCheck.length}`);
    }
    console.log(`  ✓ All maintenance tables exist in fresh database`);

    // Verify shared lock check in fn_generate_ticket and fn_transfer_ticket
    const { rows: fnCheck } = await freshPool.query(`
      SELECT routine_name, routine_definition 
      FROM information_schema.routines 
      WHERE routine_schema = 'public' 
        AND routine_name IN ('fn_generate_ticket', 'fn_call_next_ticket', 'fn_transfer_ticket', 'fn_complete_ticket', 'fn_skip_ticket', 'fn_cancel_ticket');
    `);
    if (fnCheck.length !== 6) {
      throw new Error(`Expected 6 queue functions, found ${fnCheck.length}`);
    }
    for (const fn of fnCheck) {
      if (!fn.routine_definition.includes('qms_queue_maintenance_lock')) {
        throw new Error(`Function ${fn.routine_name} missing qms_queue_maintenance_lock check`);
      }
    }
    console.log(`  ✓ All 6 queue functions contain qms_queue_maintenance_lock serialization check`);
    await freshPool.end();

    // -------------------------------------------------------------
    // PART 2: UPGRADE PATH FROM 020
    // -------------------------------------------------------------
    console.log('\n🔄 [PART 2] Verifying Upgrade Path from Prior 020 State...');
    await rootPool.query(`DROP DATABASE IF EXISTS ${UPGRADE_DB};`);
    await rootPool.query(`CREATE DATABASE ${UPGRADE_DB};`);
    console.log(`  ✓ Created isolated upgrade database: ${UPGRADE_DB}`);

    const upgradePool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      database: UPGRADE_DB,
      user: creds.user || 'qms_app',
      password: creds.password
    });

    // Create tracking table and apply migrations 001..020 only
    await upgradePool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        checksum TEXT
      );
    `);

    const files001to020 = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight') && f <= '020_ticket_reset_and_maintenance.sql')
      .sort();

    console.log(`  Applying baseline migrations 001 to 020 (${files001to020.length} files)...`);
    for (const f of files001to020) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
      const crypto = require('crypto');
      const hash = crypto.createHash('md5').update(sql).digest('hex');
      const client = await upgradePool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [f, hash]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
    console.log('  ✓ Baseline migrations 001..020 applied successfully.');

    // Now run Migrator with pending forward migrations (021 and 022)
    const upgradeMigrator = new Migrator(upgradePool, migrationsDir);
    const upgradeStatusBefore = await upgradeMigrator.getStatus();
    console.log(`  ✓ Pre-upgrade status: ${upgradeStatusBefore.applied} applied, ${upgradeStatusBefore.pending} pending`);
    if (upgradeStatusBefore.pending < 2 || !upgradeStatusBefore.pendingFiles.includes('021_queue_maintenance_operations.sql') || !upgradeStatusBefore.pendingFiles.includes('022_cloud_ticket_reset_boundary.sql')) {
      throw new Error(`Expected pending migrations 021 and 022, got: ${JSON.stringify(upgradeStatusBefore.pendingFiles)}`);
    }

    const upgradeResult = await upgradeMigrator.migrate();
    if (upgradeResult.errors.length > 0) {
      throw new Error(`Upgrade migration failed: ${JSON.stringify(upgradeResult.errors)}`);
    }
    console.log(`  ✓ Upgrade successfully applied pending forward migrations: ${upgradeResult.applied.join(', ')}`);

    // Verify 020 checksum remained untouched
    const { rows: postUpgrade020 } = await upgradePool.query(
      "SELECT filename, checksum, applied_at FROM schema_migrations WHERE filename = '020_ticket_reset_and_maintenance.sql'"
    );
    if (postUpgrade020[0].checksum !== EXPECTED_020_CHECKSUM) {
      throw new Error(`Upgrade altered 020 checksum! Expected ${EXPECTED_020_CHECKSUM}, got ${postUpgrade020[0].checksum}`);
    }
    console.log(`  ✓ Migration 020 checksum was preserved completely: ${postUpgrade020[0].checksum}`);

    // Verify 021 forward migration updated the transfer, complete, skip, cancel functions
    const { rows: upFnCheck } = await upgradePool.query(`
      SELECT routine_name, routine_definition 
      FROM information_schema.routines 
      WHERE routine_schema = 'public' 
        AND routine_name IN ('fn_transfer_ticket', 'fn_complete_ticket', 'fn_skip_ticket', 'fn_cancel_ticket');
    `);
    if (upFnCheck.length !== 4) {
      throw new Error(`Expected 4 updated queue functions, found ${upFnCheck.length}`);
    }
    for (const fn of upFnCheck) {
      if (!fn.routine_definition.includes('qms_queue_maintenance_lock')) {
        throw new Error(`Function ${fn.routine_name} missing qms_queue_maintenance_lock after upgrade`);
      }
    }
    console.log(`  ✓ All forward migration functions verified active in upgraded database`);

    // Verify idempotent re-run does nothing
    const noopResult = await upgradeMigrator.migrate();
    if (noopResult.applied.length !== 0 || noopResult.errors.length !== 0) {
      throw new Error('Migrator re-run on up-to-date schema was not a no-op');
    }
    console.log(`  ✓ Idempotent re-run on up-to-date schema verified (0 pending)`);

    await upgradePool.end();

    // Clean up temporary test databases
    await rootPool.query(`DROP DATABASE IF EXISTS ${FRESH_DB};`);
    await rootPool.query(`DROP DATABASE IF EXISTS ${UPGRADE_DB};`);
    console.log(`  ✓ Cleaned up temporary test databases`);

    console.log('\n================================================================');
    console.log('✅ ALL MIGRATION SAFETY CHECKS PASSED (FRESH & UPGRADE PATHS)');
    console.log('================================================================');
    return true;
  } finally {
    await rootPool.end();
  }
}

if (require.main === module) {
  runMigrationSafetyTests()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('\n❌ Migration safety test failed:', err);
      process.exit(1);
    });
}

module.exports = { runMigrationSafetyTests };
