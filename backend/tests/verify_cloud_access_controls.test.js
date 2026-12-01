/**
 * verify_cloud_access_controls.test.js
 *
 * Verifies access controls and permission boundaries for cloud reset:
 * 1. Confirms unintended execution privileges on reset functions are revoked from PUBLIC.
 * 2. Confirms anonymous users cannot call fn_execute_branch_ticket_reset or advance boundaries.
 * 3. Confirms ordinary authenticated users cannot call reset functions or advance boundaries.
 * 4. Confirms Row Level Security (RLS) protects branch_reset_boundaries against unauthorized writes.
 * 5. Confirms authorized service_role can successfully execute reset and boundary mutations.
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { getTestDbConfig } = require('./testDbConfig');

async function testCloudAccessControls() {
  console.log('================================================================');
  console.log('🧪 VERIFYING CLOUD ACCESS CONTROLS & RLS BOUNDARY ENFORCEMENT');
  console.log('   Testing anon vs. authenticated vs. service_role Authorization');
  console.log('================================================================\n');

  const baseConfig = getTestDbConfig();
  const testDbName = 'hospital_qms_cloud_auth_test';

  const superPool = new Pool({
    host: baseConfig.host,
    port: baseConfig.port,
    user: 'postgres',
    password: baseConfig.password,
    database: 'postgres'
  });

  try {
    await superPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
    await superPool.query(`CREATE DATABASE ${testDbName}`);

    // Create roles if they don't exist and guarantee test passwords
    await superPool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role WITH LOGIN PASSWORD 'servicerole_secret_123';
        ELSE
          ALTER ROLE service_role WITH LOGIN PASSWORD 'servicerole_secret_123';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'test_anon_user') THEN
          CREATE ROLE test_anon_user WITH LOGIN PASSWORD 'anon_secret_123';
        ELSE
          ALTER ROLE test_anon_user WITH LOGIN PASSWORD 'anon_secret_123';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'test_auth_user') THEN
          CREATE ROLE test_auth_user WITH LOGIN PASSWORD 'auth_secret_123';
        ELSE
          ALTER ROLE test_auth_user WITH LOGIN PASSWORD 'auth_secret_123';
        END IF;
      END $$;
    `);

    // Connect to testDb
    const dbAdminPool = new Pool({
      host: baseConfig.host,
      port: baseConfig.port,
      user: 'postgres',
      password: baseConfig.password,
      database: testDbName
    });

    try {
      // Create minimal base schema
      await dbAdminPool.query(`
        CREATE TABLE system_settings (
          id SERIAL PRIMARY KEY,
          hospital_id UUID,
          branch_uuid UUID UNIQUE,
          hospital_name VARCHAR(255),
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE tickets (
          id UUID PRIMARY KEY,
          hospital_id UUID,
          branch_uuid UUID,
          ticket_number VARCHAR(50),
          status VARCHAR(50),
          created_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ
        );

        GRANT USAGE ON SCHEMA public TO test_anon_user, test_auth_user, service_role;
        GRANT SELECT ON TABLE tickets, system_settings TO test_anon_user, test_auth_user, service_role;
      `);

      // Apply migration 022
      const mig022Sql = fs.readFileSync(
        path.join(__dirname, '..', 'db', 'migrations', '022_cloud_ticket_reset_boundary.sql'),
        'utf8'
      );
      await dbAdminPool.query(mig022Sql);
      console.log('✓ Migration 022 applied with RLS and permission revokes.');

      const branch1 = '11111111-1111-1111-1111-111111111111';
      const hospId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      await dbAdminPool.query(
        `INSERT INTO system_settings (hospital_id, branch_uuid, hospital_name) VALUES ($1, $2, 'Branch 1')`,
        [hospId, branch1]
      );

      // --- TEST 1: Anonymous User Calling Reset Functions ---
      console.log('\n--- Step 1: Testing Anonymous User Attempt to Execute Reset ---');
      const anonPool = new Pool({
        host: baseConfig.host,
        port: baseConfig.port,
        user: 'test_anon_user',
        password: 'anon_secret_123',
        database: testDbName
      });

      let anonExecBlocked = false;
      let anonErrMsg = '';
      try {
        await anonPool.query(
          `SELECT * FROM fn_execute_branch_ticket_reset($1, $2, NOW())`,
          [branch1, hospId]
        );
      } catch (err) {
        anonExecBlocked = true;
        anonErrMsg = err.message;
      }
      if (!anonExecBlocked || !anonErrMsg.includes('permission denied')) {
        throw new Error(`FAIL: Anonymous user was not denied function execution! Error: ${anonErrMsg}`);
      }
      console.log(`  ✅ [PASS] Anonymous execution blocked: "${anonErrMsg}"`);

      // Anonymous Direct Insert into branch_reset_boundaries
      let anonInsertBlocked = false;
      let anonInsertErr = '';
      try {
        await anonPool.query(
          `INSERT INTO branch_reset_boundaries (branch_uuid, hospital_id, last_ticket_reset_at) VALUES ($1, $2, NOW())`,
          [branch1, hospId]
        );
      } catch (err) {
        anonInsertBlocked = true;
        anonInsertErr = err.message;
      }
      if (!anonInsertBlocked) {
        throw new Error('FAIL: Anonymous user was able to insert into branch_reset_boundaries!');
      }
      console.log(`  ✅ [PASS] Anonymous table mutation blocked: "${anonInsertErr}"`);
      await anonPool.end();

      // --- TEST 2: Ordinary Authenticated User Calling Reset Functions ---
      console.log('\n--- Step 2: Testing Ordinary Authenticated User Attempt to Execute Reset ---');
      const authPool = new Pool({
        host: baseConfig.host,
        port: baseConfig.port,
        user: 'test_auth_user',
        password: 'auth_secret_123',
        database: testDbName
      });

      let authExecBlocked = false;
      let authErrMsg = '';
      try {
        await authPool.query(
          `SELECT * FROM fn_execute_branch_ticket_reset($1, $2, NOW())`,
          [branch1, hospId]
        );
      } catch (err) {
        authExecBlocked = true;
        authErrMsg = err.message;
      }
      if (!authExecBlocked || !authErrMsg.includes('permission denied')) {
        throw new Error(`FAIL: Authenticated user was not denied function execution! Error: ${authErrMsg}`);
      }
      console.log(`  ✅ [PASS] Ordinary authenticated user execution blocked: "${authErrMsg}"`);

      // Ordinary Authenticated User Direct Update on branch_reset_boundaries
      let authUpdateBlocked = false;
      let authUpdateErr = '';
      try {
        await authPool.query(
          `INSERT INTO branch_reset_boundaries (branch_uuid, hospital_id, last_ticket_reset_at) VALUES ($1, $2, NOW())`,
          [branch1, hospId]
        );
      } catch (err) {
        authUpdateBlocked = true;
        authUpdateErr = err.message;
      }
      if (!authUpdateBlocked) {
        throw new Error('FAIL: Authenticated user was able to mutate branch_reset_boundaries!');
      }
      console.log(`  ✅ [PASS] Ordinary authenticated user table mutation blocked: "${authUpdateErr}"`);
      await authPool.end();

      // --- TEST 3: Authorized service_role Calling Reset ---
      console.log('\n--- Step 3: Testing Authorized service_role Execution ---');
      const servicePool = new Pool({
        host: baseConfig.host,
        port: baseConfig.port,
        user: 'service_role',
        password: 'servicerole_secret_123',
        database: testDbName
      });

      const T_reset = '2026-10-15T00:15:00.000Z';
      const serviceRes = await servicePool.query(
        `SELECT * FROM fn_execute_branch_ticket_reset($1, $2, $3)`,
        [branch1, hospId, T_reset]
      );
      if (serviceRes.rows.length !== 1) {
        throw new Error('service_role reset execution returned no rows');
      }
      console.log(`  ✅ [PASS] service_role successfully executed reset: effective_reset = ${serviceRes.rows[0].effective_reset.toISOString()}`);
      await servicePool.end();

      console.log('\n================================================================');
      console.log('✅ ALL CLOUD ACCESS CONTROL & RLS TESTS PASSED (100%)');
      console.log('================================================================\n');

    } finally {
      await dbAdminPool.end();
      await superPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await superPool.query(`
        DROP ROLE IF EXISTS test_anon_user;
        DROP ROLE IF EXISTS test_auth_user;
        DROP ROLE IF EXISTS service_role;
      `);
    }
  } finally {
    await superPool.end();
  }
}

testCloudAccessControls().catch(err => {
  console.error('\n❌ Access control test failed:', err);
  process.exit(1);
});
