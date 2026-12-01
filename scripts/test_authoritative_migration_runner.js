const { Pool } = require('../backend/node_modules/pg');
const fs = require('fs');
const path = require('path');
const Migrator = require('../backend/db/migrator');

async function run() {
  console.log('=============================================================');
  console.log('AUTHORITATIVE MIGRATION RUNNER & ISOLATED DATABASE VERIFICATION');
  console.log('=============================================================');

  const credsPath = 'C:/ProgramData/HospitalQMS/credentials.json';
  if (!fs.existsSync(credsPath)) {
    throw new Error(`Credentials file not found at ${credsPath}`);
  }
  const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));

  const adminPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user || 'qms_app',
    password: creds.password,
    database: creds.database || 'hospital_qms'
  });

  const testDbName = 'qms_isolated_migration_test';

  console.log(`\n1. Creating isolated test database '${testDbName}'...`);
  // Terminate any existing connections to test db
  await adminPool.query(`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity 
    WHERE datname = '${testDbName}' AND pid <> pg_backend_pid();
  `).catch(() => {});
  await adminPool.query(`DROP DATABASE IF EXISTS ${testDbName};`);
  await adminPool.query(`CREATE DATABASE ${testDbName};`);
  console.log(`   ✅ Database '${testDbName}' created cleanly.`);

  // Connect to the isolated test database
  const isolatedPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user || 'qms_app',
    password: creds.password,
    database: testDbName
  });

  try {
    // 2. Point Migrator to the packaged migrations folder
    const packagedMigDir = path.resolve('dist-installer/win-unpacked/resources/app/backend/db/migrations');
    const sourceMigDir = path.resolve('backend/db/migrations');
    const migDirToTest = fs.existsSync(packagedMigDir) ? packagedMigDir : sourceMigDir;

    console.log(`\n2. Running authoritative Migrator from: ${migDirToTest}`);
    const migrator = new Migrator(isolatedPool, migDirToTest);

    const migResult = await migrator.migrate();
    console.log(`   Applied: ${migResult.applied.length} migrations`);
    if (migResult.errors.length > 0) {
      console.error('   ❌ Migration Errors:', migResult.errors);
      throw new Error(`Migration runner encountered ${migResult.errors.length} errors.`);
    }

    if (migResult.applied.length !== 14) {
      throw new Error(`Expected exactly 14 migrations to be applied, but got ${migResult.applied.length}`);
    }
    console.log('   ✅ All 14 forward migrations applied successfully!');

    // 3. Verify schema_migrations table
    console.log('\n3. Verifying schema_migrations tracking table...');
    const { rows: migRows } = await isolatedPool.query('SELECT id, filename, checksum, applied_at FROM schema_migrations ORDER BY id ASC;');
    console.log(`   Found ${migRows.length} migration records in schema_migrations:`);
    migRows.forEach(r => console.log(`     - [${r.id}] ${r.filename} (Checksum: ${r.checksum ? r.checksum.slice(0, 8) : 'none'})`));

    // 4. Verify core tables and schema elements
    console.log('\n4. Verifying core tables and views...');
    const { rows: tableRows } = await isolatedPool.query(`
      SELECT table_name FROM information_schema.tables 
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name;
    `);
    const tableNames = tableRows.map(r => r.table_name);
    console.log(`   Created tables (${tableNames.length}):`, tableNames.join(', '));

    const requiredTables = [
      'departments', 'counters', 'tickets', 'users', 'system_settings',
      'sync_outbox', 'media_files', 'schema_migrations'
    ];
    for (const reqT of requiredTables) {
      if (!tableNames.includes(reqT)) {
        throw new Error(`Required table '${reqT}' missing from public schema!`);
      }
    }
    console.log('   ✅ All core required tables are present.');

    // Verify migration 013 (normalized department unique indexes) and 014 (sequence formatting in fn_generate_ticket)
    console.log('\n5. Verifying migration 013 & 014 schema additions...');
    const { rows: indexRows } = await isolatedPool.query(`
      SELECT indexname FROM pg_indexes 
      WHERE tablename = 'departments' AND indexname = 'uq_departments_name_lower';
    `);
    if (indexRows.length === 0) {
      throw new Error("Migration 013 unique functional index 'uq_departments_name_lower' missing from departments table!");
    }
    console.log("   ✅ departments functional index 'uq_departments_name_lower' verified (Migration 013).");

    const { rows: funcRows } = await isolatedPool.query(`
      SELECT proname FROM pg_proc WHERE proname = 'fn_generate_ticket';
    `);
    if (funcRows.length === 0) {
      throw new Error("Migration 014 function 'fn_generate_ticket' missing from database!");
    }
    console.log(`   ✅ Migration 014 function 'fn_generate_ticket' verified.`);

    // 6. Execute complete ticket workflow in isolated database
    console.log('\n6. Executing complete ticket workflow on isolated database...');

    // A. Check / insert department
    let deptId;
    const { rows: deptRows } = await isolatedPool.query("SELECT id FROM departments LIMIT 1;");
    if (deptRows.length > 0) {
      deptId = deptRows[0].id;
    } else {
      const insDept = await isolatedPool.query(`
        INSERT INTO departments (name, code, prefix, active) 
        VALUES ('General Medicine', 'GEN', 'G', true) 
        RETURNING id;
      `);
      deptId = insDept.rows[0].id;
    }
    console.log(`   A. Using Department ID: ${deptId}`);

    // B. Check / insert counter
    let counterId;
    const { rows: counterRows } = await isolatedPool.query("SELECT id FROM counters LIMIT 1;");
    if (counterRows.length > 0) {
      counterId = counterRows[0].id;
    } else {
      const insCounter = await isolatedPool.query(`
        INSERT INTO counters (name, counter_number, department_id, status) 
        VALUES ('Counter 1', 1, $1, 'active') 
        RETURNING id;
      `, [deptId]);
      counterId = insCounter.rows[0].id;
    }
    console.log(`   B. Using Counter ID: ${counterId}`);

    // C. Issue Ticket (Workflow Step 1)
    const insTicket = await isolatedPool.query(`
      INSERT INTO tickets (ticket_number, department_id, status, priority, created_at) 
      VALUES ('G001', $1, 'waiting', 'normal', NOW()) 
      RETURNING id, ticket_number, status;
    `, [deptId]);
    const ticketId = insTicket.rows[0].id;
    console.log(`   C. Ticket Issued: ${insTicket.rows[0].ticket_number} (Status: ${insTicket.rows[0].status})`);

    // D. Call Next Ticket (Workflow Step 2: Atomic Claim)
    const callTicket = await isolatedPool.query(`
      UPDATE tickets 
      SET status = 'called', assigned_counter_id = $1, called_at = NOW(), call_count = 1 
      WHERE id = $2 AND status = 'waiting' 
      RETURNING id, ticket_number, status, assigned_counter_id;
    `, [counterId, ticketId]);
    if (callTicket.rowCount !== 1) throw new Error("Failed to call ticket!");
    console.log(`   D. Ticket Called: ${callTicket.rows[0].ticket_number} to Counter ${counterId} (Status: ${callTicket.rows[0].status})`);

    // E. Start Serving (Workflow Step 3)
    const serveTicket = await isolatedPool.query(`
      UPDATE tickets 
      SET status = 'serving', served_at = NOW() 
      WHERE id = $1 AND status = 'called' 
      RETURNING id, ticket_number, status;
    `, [ticketId]);
    if (serveTicket.rowCount !== 1) throw new Error("Failed to transition ticket to serving!");
    console.log(`   E. Ticket Serving: ${serveTicket.rows[0].ticket_number} (Status: ${serveTicket.rows[0].status})`);

    // F. Complete Service (Workflow Step 4)
    const completeTicket = await isolatedPool.query(`
      UPDATE tickets 
      SET status = 'completed', completed_at = NOW() 
      WHERE id = $1 AND status = 'serving' 
      RETURNING id, ticket_number, status, completed_at;
    `, [ticketId]);
    if (completeTicket.rowCount !== 1) throw new Error("Failed to complete ticket!");
    console.log(`   F. Ticket Completed: ${completeTicket.rows[0].ticket_number} at ${completeTicket.rows[0].completed_at} (Status: ${completeTicket.rows[0].status})`);

    // G. Verify audit state
    const { rows: verifyRows } = await isolatedPool.query("SELECT status, called_at, served_at, completed_at FROM tickets WHERE id = $1;", [ticketId]);
    const finalTicket = verifyRows[0];
    if (finalTicket.status !== 'completed' || !finalTicket.called_at || !finalTicket.served_at || !finalTicket.completed_at) {
      throw new Error("Ticket workflow audit verification failed!");
    }
    console.log("   G. Complete Ticket Lifecycle Audit Verified: All timestamps recorded.");

    console.log('\n=============================================================');
    console.log('✅ ALL 14 MIGRATIONS AND COMPLETE TICKET WORKFLOW VERIFIED PASS!');
    console.log('=============================================================');
  } finally {
    await isolatedPool.end();
    // Drop test database
    console.log(`\nCleaning up isolated database '${testDbName}'...`);
    await adminPool.query(`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity 
      WHERE datname = '${testDbName}' AND pid <> pg_backend_pid();
    `).catch(() => {});
    await adminPool.query(`DROP DATABASE IF EXISTS ${testDbName};`);
    await adminPool.end();
    console.log('Cleaned up cleanly.');
  }
}

run().catch(err => {
  console.error('\n❌ TEST RUNNER FAILED:', err);
  process.exit(1);
});
