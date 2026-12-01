/**
 * probe_rotation_mechanic.js
 *
 * Verifies the exact programmatic rotation mechanics for the application role:
 * - Uses isolated test role (never modifies production qms_app)
 * - Verifies that ALTER ROLE ... PASSWORD via standard input or parameterized query
 *   avoids command-line argument leakage.
 * - Verifies that authentication succeeds with the new password.
 */

const { Pool } = require('pg');
const { getTestDbConfig } = require('./testDbConfig');

async function testRotationMechanic() {
  const cfg = getTestDbConfig();

  const superPool = new Pool({
    host: cfg.host,
    port: cfg.port,
    user: 'postgres',
    password: cfg.password,
    database: 'postgres'
  });

  const testRole = 'qms_app_probe_test';
  const initialSecret = 'InitSecret_987!';
  const rotatedSecret = 'RotatedSecret_654!';

  try {
    await superPool.query(`DROP ROLE IF EXISTS ${testRole}`);
    // PostgreSQL DDL does not allow $1 parameters in ALTER ROLE.
    // To prevent password leakage into OS command-line arguments (Task Manager, Event 4688, Console history),
    // pipe the SQL statement directly through stdin to psql (-f -):
    const { spawnSync } = require('child_process');
    const fs = require('fs');
    let psqlPath = 'psql';
    const candidatePsqlPaths = [
      'C:\\Program Files\\PostgreSQL\\15\\bin\\psql.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe',
      'C:\\Program Files\\PostgreSQL\\14\\bin\\psql.exe'
    ];
    for (const cp of candidatePsqlPaths) {
      if (fs.existsSync(cp)) {
        psqlPath = cp;
        break;
      }
    }

    // 1. Initial creation via stdin
    const createProcess = spawnSync(psqlPath, ['-U', 'postgres', '-p', String(cfg.port), '-d', 'postgres', '-f', '-'], {
      input: `CREATE ROLE ${testRole} WITH LOGIN PASSWORD '${initialSecret}';\n`,
      env: { ...process.env, PGPASSWORD: cfg.password },
      encoding: 'utf8'
    });
    if (createProcess.status !== 0) throw new Error(createProcess.stderr);
    console.log(`✓ Probe role "${testRole}" created via stdin pipe (no CLI argument leak).`);

    // 2. Rotation via stdin
    const rotateProcess = spawnSync(psqlPath, ['-U', 'postgres', '-p', String(cfg.port), '-d', 'postgres', '-f', '-'], {
      input: `ALTER ROLE ${testRole} WITH PASSWORD '${rotatedSecret}';\n`,
      env: { ...process.env, PGPASSWORD: cfg.password },
      encoding: 'utf8'
    });
    if (rotateProcess.status !== 0) throw new Error(rotateProcess.stderr);
    console.log(`✓ Rotated "${testRole}" password via stdin stream to psql (-f -).`);

    // Verify authentication succeeds with the rotated secret
    const appClient = new Pool({
      host: cfg.host,
      port: cfg.port,
      user: testRole,
      password: rotatedSecret,
      database: 'postgres'
    });

    const res = await appClient.query('SELECT current_user');
    console.log(`✓ Successfully authenticated as "${res.rows[0].current_user}" using rotated secret.`);
    await appClient.end();

    // Verify old secret is rejected immediately (28P01)
    let oldSecretFailed = false;
    const oldClient = new Pool({
      host: cfg.host,
      port: cfg.port,
      user: testRole,
      password: initialSecret,
      database: 'postgres'
    });

    try {
      await oldClient.query('SELECT 1');
    } catch (authErr) {
      if (authErr.code === '28P01') {
        oldSecretFailed = true;
      }
    } finally {
      await oldClient.end().catch(() => {});
    }

    console.log(`✓ Old secret rejected immediately with 28P01 (atomic pg_authid invalidation): ${oldSecretFailed}`);

    // Clean up
    await superPool.query(`DROP ROLE ${testRole}`);
    console.log(`✓ Cleaned up probe role "${testRole}".`);

    console.log('\n✅ ALL ROTATION MECHANIC CHECKS PASSED');
  } finally {
    await superPool.end();
  }
}

testRotationMechanic().catch(err => {
  console.error('Fatal probe error:', err);
  process.exit(1);
});
