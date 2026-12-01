const { Pool } = require('../backend/node_modules/pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const credPath = 'C:\\ProgramData\\HospitalQMS\\credentials.json';
const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));

const adminPool = new Pool({
  host: '127.0.0.1',
  port: creds.port,
  user: creds.user,
  password: creds.password,
  database: 'postgres',
});

const TEST_DB = 'qms_test_v104_partial_repair';

async function run() {
  console.log('=============================================================');
  console.log('TEST: PARTIALLY MIGRATED v1.0.4 REPAIR & DATA PRESERVATION');
  console.log('=============================================================');

  // Step 1: Create isolated test DB
  console.log(`\n1. Initializing isolated database '${TEST_DB}'...`);
  await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await adminPool.query(`CREATE DATABASE ${TEST_DB} OWNER ${creds.user}`);
  console.log(`   ✅ Database '${TEST_DB}' created.`);

  const testDbPool = new Pool({
    host: '127.0.0.1',
    port: creds.port,
    user: creds.user,
    password: creds.password,
    database: TEST_DB,
  });

  try {
    const migrationsDir = path.join(__dirname, '..', 'backend', 'db', 'migrations');

    // Step 2: Apply Migration 001
    console.log('\n2. Simulating pre-failure state: applying 001_initial_schema.sql...');
    const mig001Sql = fs.readFileSync(path.join(migrationsDir, '001_initial_schema.sql'), 'utf8');
    const hash001 = crypto.createHash('md5').update(mig001Sql).digest('hex');

    await testDbPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        checksum VARCHAR(64),
        installed_on TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await testDbPool.query(mig001Sql);
    await testDbPool.query(
      'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
      ['001_initial_schema.sql', hash001]
    );
    console.log('   ✅ 001_initial_schema.sql applied and recorded.');

    // Step 3: Insert existing operational data that must be preserved
    console.log('\n3. Inserting pre-existing operational data before migration failure...');
    const deptRes = await testDbPool.query(`
      INSERT INTO departments (id, name, code, prefix, active, created_at, updated_at)
      VALUES (gen_random_uuid(), 'Emergency Department', 'EMR', 'E', true, NOW(), NOW())
      RETURNING id
    `);
    const testDeptId = deptRes.rows[0].id;

    const counterRes = await testDbPool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, type, status, created_at, updated_at)
      VALUES (gen_random_uuid(), 1, 'Emergency Counter 1', $1, 'department', 'active', NOW(), NOW())
      RETURNING id
    `, [testDeptId]);
    const testCounterId = counterRes.rows[0].id;

    await testDbPool.query(`
      INSERT INTO patients (id, name, phone, created_at, updated_at)
      VALUES (gen_random_uuid(), 'John Doe', '03001234567', NOW(), NOW())
    `);
    console.log('   ✅ Operational data seeded (Emergency Department, Counter 1, Patient John Doe).');

    // Step 4: Simulate exact v1.0.4 partial commit on 002_indexes_constraints.sql
    console.log('\n4. Simulating v1.0.4 failure: partial execution of 002 up to line 8...');
    // Line 8: ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_current_ticket_id_fkey;
    await testDbPool.query('ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_current_ticket_id_fkey');
    // Notice: 002_indexes_constraints.sql was NOT inserted into schema_migrations because it aborted at line 9!
    const { rows: preCheck } = await testDbPool.query("SELECT filename FROM schema_migrations");
    console.log(`   Migrations in ledger before repair: ${preCheck.map(r => r.filename).join(', ')}`);

    // Step 5: Execute atomic repair using PowerShell install-pg.ps1 logic
    console.log('\n5. Executing atomic repair across all pending migrations (002-014)...');
    const psqlPath = path.join(__dirname, '..', 'installer', 'postgresql', 'pgsql', 'bin', 'psql.exe');
    const allFiles = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    for (const sqlFileName of allFiles) {
      const { rows: chk } = await testDbPool.query(
        'SELECT count(*) FROM schema_migrations WHERE filename = $1',
        [sqlFileName]
      );
      if (parseInt(chk[0].count, 10) === 0) {
        console.log(`   🔄 Applying and recording atomically: ${sqlFileName}...`);
        const fullPath = path.join(migrationsDir, sqlFileName);
        const sqlText = fs.readFileSync(fullPath, 'utf8');
        const hash = crypto.createHash('md5').update(sqlText).digest('hex');
        
        // Execute combined atomic transaction (matching install-pg.ps1 updated runner)
        const atomicScript = `BEGIN;\n${sqlText}\nINSERT INTO schema_migrations (filename, checksum) VALUES ('${sqlFileName}', '${hash}') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;\nCOMMIT;\n`;
        const tempSql = path.join(__dirname, '..', 'scratch', `atomic_${Date.now()}_${sqlFileName}`);
        fs.writeFileSync(tempSql, atomicScript, 'utf8');

        try {
          execSync(`"${psqlPath}" -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p ${creds.port} -U ${creds.user} -d ${TEST_DB} -f "${tempSql}"`, {
            env: { ...process.env, PGPASSWORD: creds.password, PGOPTIONS: '-c client_min_messages=warning' },
            stdio: 'pipe'
          });
          console.log(`   ✅ Atomically committed: ${sqlFileName} (MD5: ${hash.substring(0, 8)})`);
        } finally {
          if (fs.existsSync(tempSql)) fs.unlinkSync(tempSql);
        }
      } else {
        console.log(`   ⏭️ Already applied: ${sqlFileName}`);
      }
    }

    // Step 6: Verify all 14 migrations are in schema_migrations
    console.log('\n6. Verifying schema_migrations integrity after repair...');
    const { rows: postCheck } = await testDbPool.query("SELECT id, filename, checksum FROM schema_migrations ORDER BY id");
    console.log(`   Total migrations recorded: ${postCheck.length} / 14`);
    if (postCheck.length !== 14) {
      throw new Error(`Expected 14 migrations, got ${postCheck.length}`);
    }

    // Step 7: Verify PRESERVATION of pre-existing operational data
    console.log('\n7. Verifying pre-existing operational data preservation...');
    const { rows: deptRows } = await testDbPool.query("SELECT name, code FROM departments WHERE id = $1", [testDeptId]);
    const { rows: counterRows } = await testDbPool.query("SELECT name, counter_number FROM counters WHERE id = $1", [testCounterId]);
    const { rows: patientRows } = await testDbPool.query("SELECT name, phone FROM patients WHERE phone = '03001234567'");

    if (deptRows.length === 0 || deptRows[0].code !== 'EMR') {
      throw new Error('Pre-existing Emergency Department was lost or corrupted!');
    }
    console.log(`   ✅ Pre-existing Department preserved: ${deptRows[0].name} (${deptRows[0].code})`);

    if (counterRows.length === 0 || counterRows[0].counter_number !== 1) {
      throw new Error('Pre-existing Counter was lost or corrupted!');
    }
    console.log(`   ✅ Pre-existing Counter preserved: ${counterRows[0].name} (#${counterRows[0].counter_number})`);

    if (patientRows.length === 0 || patientRows[0].name !== 'John Doe') {
      throw new Error('Pre-existing Patient was lost or corrupted!');
    }
    console.log(`   ✅ Pre-existing Patient preserved: ${patientRows[0].name} (${patientRows[0].phone})`);

    console.log('\n=============================================================');
    console.log('✅ REPAIR & DATA PRESERVATION TEST PASSED WITH 100% SUCCESS!');
    console.log('=============================================================');
  } finally {
    await testDbPool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    console.log(`Cleaned up test database '${TEST_DB}'.`);
  }
}

run()
  .then(() => {
    adminPool.end();
    process.exit(0);
  })
  .catch(err => {
    console.error('❌ Test failed:', err);
    adminPool.end();
    process.exit(1);
  });
