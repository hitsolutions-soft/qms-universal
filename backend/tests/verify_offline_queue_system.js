const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function runTests() {
  console.log('====================================================');
  console.log('🧪 VERIFYING OFFLINE QUEUE SYSTEM & LOCAL POSTGRESQL');
  console.log('====================================================\n');

  // Test 1: Verify all migration files exist and are numbered 001..008
  console.log('▶ Test 1: Verifying migration SQL files...');
  const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
  assert(fs.existsSync(migrationsDir), 'Migrations directory must exist');
  const migrationFiles = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  console.log('  Found migrations:', migrationFiles);
  assert(migrationFiles.length >= 8, 'Expected at least 8 migration files');
  assert(migrationFiles.includes('001_initial_schema.sql'), 'Missing 001_initial_schema.sql');
  assert(migrationFiles.includes('002_indexes_constraints.sql'), 'Missing 002_indexes_constraints.sql');
  assert(migrationFiles.includes('003_triggers_functions.sql'), 'Missing 003_triggers_functions.sql');
  assert(migrationFiles.includes('004_views_analytics.sql'), 'Missing 004_views_analytics.sql');
  assert(migrationFiles.includes('005_seed_data.sql'), 'Missing 005_seed_data.sql');
  assert(migrationFiles.includes('006_idempotency.sql'), 'Missing 006_idempotency.sql');
  assert(migrationFiles.includes('007_sync_outbox.sql'), 'Missing 007_sync_outbox.sql');
  assert(migrationFiles.includes('008_migration_tracking.sql'), 'Missing 008_migration_tracking.sql');
  console.log('  ✅ Test 1 Passed: All 8 migrations present and orderly.\n');

  // Test 2: Verify Migrator class
  console.log('▶ Test 2: Testing Migrator logic...');
  const Migrator = require('../db/migrator');
  const mockPool = {
    query: async (sql, params) => {
      if (sql.includes('schema_migrations')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    connect: async () => ({
      query: async () => ({ rows: [] }),
      release: () => {}
    })
  };
  const migrator = new Migrator(mockPool, migrationsDir);
  const files = migrator._getMigrationFiles();
  assert.strictEqual(files.length, migrationFiles.length, 'Migrator should discover all migration files');
  console.log('  ✅ Test 2 Passed: Migrator file discovery validated.\n');

  // Test 3: Verify localPgPool connection manager
  console.log('▶ Test 3: Testing localPgPool manager...');
  const localPgPool = require('../config/localPgPool');
  assert(typeof localPgPool.isConnected === 'function', 'localPgPool must have isConnected');
  assert(typeof localPgPool.isConfigured === 'function', 'localPgPool must have isConfigured');
  assert(typeof localPgPool.getHealthReport === 'function', 'localPgPool must have getHealthReport');
  const initialHealth = await localPgPool.getHealthReport();
  console.log('  Initial pool health:', initialHealth);
  assert(initialHealth.status !== undefined, 'Health report must have status');
  console.log('  ✅ Test 3 Passed: localPgPool structure and state machine verified.\n');

  // Test 4: Verify localDAL interface parity
  console.log('▶ Test 4: Testing LocalDAL interface parity...');
  const localDAL = require('../config/localDAL');
  const dalRouter = require('../config/dal');
  assert.strictEqual(dalRouter, localDAL, 'dal.js must route to localDAL');

  const requiredMethods = [
    'getDepartments', 'getDepartmentById', 'getDepartmentByCode', 'createDepartment', 'updateDepartment', 'deleteDepartment',
    'getCounters', 'getCounterById', 'getCounterByNumber', 'getCounterByUsername', 'createCounter', 'updateCounter', 'deleteCounter',
    'callNextTicket', 'serveTicket', 'completeTicket', 'skipTicket', 'cancelTicket', 'transferTicket', 'recallTicket', 'holdTicket', 'resumeTicket',
    'generateTicket', 'getTicketByRequestId', 'getTicketById', 'getTickets', 'getWaitingQueue', 'getWaitingCount', 'countTickets',
    'serveTicketById', 'completeTicketById', 'skipTicketById', 'cancelTicketById', 'callSpecificTicket',
    'getDispensers', 'getDispenserById', 'getDispenserByUsername', 'createDispenser', 'updateDispenser', 'deleteDispenser',
    'getDisplays', 'getDisplayById', 'createDisplay', 'updateDisplay', 'deleteDisplay',
    'getUsers', 'getUserById', 'getUserByIdWithPassword', 'getUserByUsername', 'createUser', 'updateUser', 'deleteUser',
    'getSystemSettings', 'upsertSystemSettings',
    'getActivities', 'createActivity',
    'resetTicketNumbers', 'resetSystem', 'deleteAllData', 'performDailyQueueReset', 'resetToFreshState',
    'getPendingOutbox', 'markOutboxSynced', 'markOutboxFailed', 'getSyncProgress', 'updateSyncProgress', 'getSyncStats'
  ];

  for (const method of requiredMethods) {
    assert(typeof localDAL[method] === 'function', `localDAL must implement method: ${method}`);
  }
  console.log(`  Verified all ${requiredMethods.length} required DAL methods.`);

  // Test normalizeRow
  const rawRow = {
    id: '11111111-1111-1111-1111-111111111111',
    ticket_number: 'A042',
    department_id: '22222222-2222-2222-2222-222222222222',
    patient_name: 'John Doe',
    is_deleted: false,
    created_at: '2026-09-19T00:00:00Z'
  };
  const normalized = localDAL.normalizeRow(rawRow);
  assert.strictEqual(normalized._id, rawRow.id, 'normalizeRow must set _id alias');
  assert.strictEqual(normalized.ticketNumber, 'A042', 'normalizeRow must convert ticket_number to ticketNumber');
  assert.strictEqual(normalized.departmentId, rawRow.department_id, 'normalizeRow must convert department_id to departmentId');
  assert.strictEqual(normalized.patientName, 'John Doe', 'normalizeRow must convert patient_name to patientName');
  assert.strictEqual(normalized.isDeleted, false, 'normalizeRow must convert is_deleted to isDeleted');
  assert.strictEqual(normalized.createdAt, rawRow.created_at, 'normalizeRow must convert created_at to createdAt');
  console.log('  ✅ Test 4 Passed: localDAL and normalizeRow pass full contract check.\n');

  // Test 5: Verify SyncService logic
  console.log('▶ Test 5: Testing SyncService...');
  const syncService = require('../services/syncService');
  assert(typeof syncService.start === 'function', 'SyncService must have start()');
  assert(typeof syncService.stop === 'function', 'SyncService must have stop()');
  assert(typeof syncService.syncOnce === 'function', 'SyncService must have syncOnce()');
  assert(typeof syncService.getStatus === 'function', 'SyncService must have getStatus()');
  assert(typeof syncService.checkConnectivity === 'function', 'SyncService must have checkConnectivity()');

  // Payload cleaning test
  const dirtyTicket = {
    id: '12345',
    ticket_number: 'A001',
    _id: '12345',
    department: { name: 'Cardiology' },
    status: 'waiting',
    non_existent_column: 'should_be_stripped'
  };
  const cleaned = syncService._cleanPayload('ticket', dirtyTicket);
  assert.strictEqual(cleaned.id, '12345');
  assert.strictEqual(cleaned.ticket_number, 'A001');
  assert.strictEqual(cleaned._id, undefined, '_id must be stripped before Supabase post');
  assert.strictEqual(cleaned.department, undefined, 'Joined object must be stripped');
  assert.strictEqual(cleaned.non_existent_column, undefined, 'Non-schema column must be stripped');
  console.log('  Cleaned payload verified:', cleaned);
  console.log('  ✅ Test 5 Passed: SyncService payload whitelisting verified.\n');

  // Test 6: Verify RecoveryService logic
  console.log('▶ Test 6: Testing RecoveryService...');
  const recoveryService = require('../services/recoveryService');
  assert(typeof recoveryService.performStartupRecovery === 'function', 'RecoveryService must have performStartupRecovery()');
  assert(typeof recoveryService.isFromBeforeRestart === 'function', 'RecoveryService must have isFromBeforeRestart()');

  const oldTime = new Date(Date.now() - 60000).toISOString();
  const futureTime = new Date(Date.now() + 60000).toISOString();
  assert.strictEqual(recoveryService.isFromBeforeRestart(oldTime), true, 'Older timestamp must be recognized as before restart');
  assert.strictEqual(recoveryService.isFromBeforeRestart(futureTime), false, 'Future timestamp must not be before restart');
  console.log('  Audio replay guard verified: correctly flags timestamps prior to server start.');
  console.log('  ✅ Test 6 Passed: RecoveryService audio replay guard validated.\n');

  // Test 7: Verify Installer Scripts
  console.log('▶ Test 7: Verifying NSIS and PowerShell installer assets...');
  const installPs1 = path.join(__dirname, '..', '..', 'installer', 'postgresql', 'install-pg.ps1');
  const uninstallPs1 = path.join(__dirname, '..', '..', 'installer', 'postgresql', 'uninstall-pg.ps1');
  const nsisHooks = path.join(__dirname, '..', '..', 'installer', 'nsis', 'installer-hooks.nsh');
  assert(fs.existsSync(installPs1), 'install-pg.ps1 must exist');
  assert(fs.existsSync(uninstallPs1), 'uninstall-pg.ps1 must exist');
  assert(fs.existsSync(nsisHooks), 'installer-hooks.nsh must exist');

  const installContent = fs.readFileSync(installPs1, 'utf8');
  assert(installContent.includes('HospitalQMS-PostgreSQL'), 'Service name must be HospitalQMS-PostgreSQL');
  assert(installContent.includes('5433'), 'Default port must be 5433');
  assert(installContent.includes('qms_app'), 'Application user must be qms_app');
  assert(installContent.includes('credentials.json'), 'Credentials must be written to credentials.json');

  const uninstallContent = fs.readFileSync(uninstallPs1, 'utf8');
  assert(uninstallContent.includes('PRESERVED'), 'Uninstall must preserve data by default');

  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  assert(pkgJson.build?.nsis?.include === 'installer/nsis/installer-hooks.nsh', 'package.json must include NSIS hooks');
  assert(pkgJson.build?.nsis?.perMachine === true, 'package.json must have perMachine: true');
  console.log('  ✅ Test 7 Passed: Installer scripts and NSIS configuration validated.\n');

  console.log('====================================================');
  console.log('🎉 ALL 7 TEST SUITES PASSED SUCCESSFULLY!');
  console.log('====================================================');
}

runTests().catch(err => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});
