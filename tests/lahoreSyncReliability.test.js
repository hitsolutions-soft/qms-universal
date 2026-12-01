'use strict';

/**
 * Lahore sync reliability unit checks (no live Supabase required).
 * Verifies cutover helpers, immediate-sync kick API, and "synced only after confirm" contract.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed += 1;
  }
}

console.log('🧪 Lahore sync reliability tests\n');

run('requestCloudSync module exports kick helper', () => {
  const mod = require('../backend/utils/requestCloudSync');
  assert.strictEqual(typeof mod.requestCloudSync, 'function');
});

run('syncService is physically decommissioned and absent from production tree', () => {
  assert.strictEqual(fs.existsSync(path.join(__dirname, '..', 'backend', 'services', 'syncService.js')), false);
});

run('lahoreSyncCutover is archived in tools/archive/backend/utils/', () => {
  const archivePath = path.join(__dirname, '..', 'tools', 'archive', 'backend', 'utils', 'lahoreSyncCutover.js');
  assert.ok(fs.existsSync(archivePath), 'Archived lahoreSyncCutover must exist');
  const cut = require(archivePath);
  assert.strictEqual(typeof cut.performLahoreSyncCutover, 'function');
  assert.ok(cut.REFERENCE_ENTITY_TYPES.includes('departments'));
  assert.ok(!cut.REFERENCE_ENTITY_TYPES.includes('tickets'));
  assert.ok(!cut.REFERENCE_ENTITY_TYPES.includes('activities'));
});

run('localDAL exposes cutover outbox helpers', () => {
  const localDALPath = path.join(__dirname, '..', 'backend', 'config', 'localDAL.js');
  const src = fs.readFileSync(localDALPath, 'utf8');
  assert.ok(src.includes('reconcileAllPendingOutbox'));
  assert.ok(src.includes('requeueReferenceSnapshotsForCloud'));
  assert.ok(src.includes('failedCount'));
});

run('ticket issue route kicks cloud sync after local save', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'routes', 'tickets.js'), 'utf8');
  assert.ok(src.includes("requestCloudSync('ticket_issued')"));
  assert.ok(!/synced:\s*true/.test(src), 'must not claim ticket synced in issue response');
});

run('counter status routes kick ordered status sync', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'routes', 'counters.js'), 'utf8');
  assert.ok(src.includes("kickTicketStatusSync('ticket_completed')"));
  assert.ok(src.includes("kickTicketStatusSync('ticket_called')"));
  assert.ok(src.includes("kickTicketStatusSync('ticket_skipped')"));
});

run('sync configure auto-enables when schema ready (unless enableSync=false)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'routes', 'sync.js'), 'utf8');
  assert.ok(src.includes('persistCloudSyncFlag'));
  assert.ok(src.includes('headOfficeSyncPublisher'));
  assert.ok(src.includes('explicitDisable'));
});

run('active Lahore runtime has empty Peshawar cloud URL', () => {
  const envPath = path.join(__dirname, '..', '.lahore-dev', 'runtime', '.env');
  const sbPath = path.join(__dirname, '..', '.lahore-dev', 'runtime', 'supabase.env');
  assert.ok(fs.existsSync(envPath));
  const env = fs.readFileSync(envPath, 'utf8');
  const sb = fs.existsSync(sbPath) ? fs.readFileSync(sbPath, 'utf8') : '';
  assert.ok(!/gyfhbulsjpzbretqykjy/i.test(env + sb));
  assert.ok(!fs.existsSync(path.join(__dirname, '..', '.lahore-dev', 'runtime', 'peshawar-supabase.env.example')));
});

run('canonical publisher manages outbox delivery without syncService', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'services', 'headOfficeSyncPublisher.js'), 'utf8');
  assert.ok(src.includes('sync_outbox'), 'Canonical publisher must query sync_outbox');
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'backend', 'services', 'syncService.js')), 'syncService must be absent');
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
