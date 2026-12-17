/**
 * Test Database Isolation & Startup Guard Manager
 *
 * Guarantees that automated test suites NEVER interact with or mutate the production
 * 'hospital_qms' database or production credential stores:
 * 1. Requires a dedicated test database ('hospital_qms_test').
 * 2. Implements a strict Startup Guard that throws immediately if connected to 'hospital_qms'.
 * 3. Enforces an isolated test credential directory in scratch/ and points QMS_TEST_CREDENTIALS_PATH there.
 * 4. Automatically provisions all 30 database migrations into 'hospital_qms_test'.
 */

const { Pool } = require('../backend/node_modules/pg');
const path = require('path');
const fs = require('fs');
const Migrator = require('../backend/db/migrator');

const TEST_DB_NAME = 'hospital_qms_test';

/**
 * Load database credentials from standard ProgramData or env
 */
function getPgCredentials() {
  if (process.env.LOCAL_PG_PORT || process.env.LOCAL_PG_HOST) {
    return {
      host: process.env.LOCAL_PG_HOST || '127.0.0.1',
      port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
      user: process.env.LOCAL_PG_USER || 'postgres',
      password: process.env.LOCAL_PG_PASSWORD || ''
    };
  }
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try {
      return JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (_) {}
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

/**
 * Startup Guard: Verifies that the connected database is NOT 'hospital_qms'.
 * @param {import('pg').Pool} pool
 */
async function assertStartupGuard(pool) {
  const { rows } = await pool.query('SELECT current_database() AS db_name');
  const activeDb = rows[0]?.db_name;

  if (!activeDb || activeDb === 'hospital_qms') {
    const errorMsg = `🛑 CRITICAL STARTUP GUARD: Automated test attempted to run against production database '${activeDb}'! Tests must use '${TEST_DB_NAME}'. Execution aborted.`;
    console.error(errorMsg);
    throw new Error(errorMsg);
  }

  if (activeDb !== TEST_DB_NAME) {
    throw new Error(`Startup Guard violation: Expected test database '${TEST_DB_NAME}', but connected to '${activeDb}'.`);
  }

  const credPath = process.env.QMS_TEST_CREDENTIALS_PATH;
  if (!credPath || credPath.includes('ProgramData\\HospitalQMS\\head_office_credentials.json')) {
    throw new Error(`Startup Guard violation: QMS_TEST_CREDENTIALS_PATH is not isolated: ${credPath}`);
  }

  console.log(`🛡️ Startup Guard passed: Connected to dedicated test database '${activeDb}'. Production 'hospital_qms' is protected.`);
}

/**
 * Setup and migrate the isolated test database, configuring environment overrides.
 */
async function setupIsolatedTestDatabase() {
  const creds = getPgCredentials();
  const host = creds.host || '127.0.0.1';
  const port = parseInt(creds.port || '5433', 10);
  const user = creds.user || 'postgres';
  const password = creds.password;

  // 1. Setup isolated credentials directory in scratch
  const scratchDir = path.join(__dirname, '..', 'scratch');
  if (!fs.existsSync(scratchDir)) fs.mkdirSync(scratchDir, { recursive: true });
  const testCredDir = path.join(scratchDir, `test_creds_${Date.now()}`);
  fs.mkdirSync(testCredDir, { recursive: true });
  const testCredFile = path.join(testCredDir, 'test_ho_credentials.json');

  // Configure environment overrides
  process.env.NODE_ENV = 'test';
  process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
  process.env.LOCAL_PG_DATABASE = TEST_DB_NAME;
  process.env.QMS_TEST_CREDENTIALS_PATH = testCredFile;

  // 2. Connect to administrative 'postgres' database to recreate TEST_DB_NAME
  const adminPool = new Pool({
    host,
    port,
    user,
    password,
    database: 'postgres'
  });

  try {
    // Terminate any existing connections to test database
    await adminPool.query(`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = '${TEST_DB_NAME}' AND pid <> pg_backend_pid();
    `);
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME};`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME};`);
    console.log(`✅ Dedicated test database '${TEST_DB_NAME}' created.`);
  } finally {
    await adminPool.end();
  }

  // 3. Connect to TEST_DB_NAME and run all migrations
  const testPool = new Pool({
    host,
    port,
    user,
    password,
    database: TEST_DB_NAME
  });

  const migrator = new Migrator(testPool);
  const migRes = await migrator.migrate();
  console.log(`✅ Applied ${migRes.applied.length} schema migration(s) to '${TEST_DB_NAME}'.`);

  // 4. Ensure admin user and baseline hospital settings exist in test database
  await testPool.query(`
    INSERT INTO users (id, username, password, role, is_active)
    VALUES ('4755a9f5-f3a1-4958-a947-7df32e0007f0', 'admin', '$2a$12$tGznUOvgyLWroa4EM45JO.rAZuQ4Enj2J2NGs8MxpeqcPL2Cwx9sC', 'admin', TRUE)
    ON CONFLICT (username) DO NOTHING;
  `);

  await testPool.query(`
    INSERT INTO system_settings (id, hospital_id, hospital_name, is_setup_complete, branch_uuid)
    VALUES ('21896802-5e60-4efd-92f2-67dd87855ebc', '00000000-0000-0000-0000-000000000001', 'Razi Hospital Test Branch', TRUE, 'b78d2412-d13e-430b-abe4-80d783860bca')
    ON CONFLICT DO NOTHING;
  `);

  // 5. Run Startup Guard assertion
  await assertStartupGuard(testPool);

  return {
    testDbName: TEST_DB_NAME,
    testCredFile,
    testCredDir,
    pool: testPool
  };
}

/**
 * Teardown the isolated test database and scratch credentials
 */
async function teardownIsolatedTestDatabase(setupInfo) {
  try {
    const localPgPool = require('../backend/config/localPgPool');
    if (localPgPool) {
      if (localPgPool._reconnectTimer) clearTimeout(localPgPool._reconnectTimer);
      if (localPgPool._pool) await localPgPool._pool.end().catch(() => {});
    }
  } catch (_) {}

  if (setupInfo?.pool) {
    try { await setupInfo.pool.end(); } catch (_) {}
  }

  if (setupInfo?.testCredDir && fs.existsSync(setupInfo.testCredDir)) {
    try { fs.rmSync(setupInfo.testCredDir, { recursive: true, force: true }); } catch (_) {}
  }

  // Drop TEST_DB_NAME via administrative pool
  const creds = getPgCredentials();
  const adminPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });

  try {
    await adminPool.query(`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = '${TEST_DB_NAME}' AND pid <> pg_backend_pid();
    `);
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME};`);
    console.log(`🧹 Dropped isolated test database '${TEST_DB_NAME}'. Production database remained completely untouched.`);
  } catch (err) {
    console.warn(`⚠️ Warning dropping test database: ${err.message}`);
  } finally {
    await adminPool.end();
  }
}

module.exports = {
  TEST_DB_NAME,
  assertStartupGuard,
  setupIsolatedTestDatabase,
  teardownIsolatedTestDatabase
};
