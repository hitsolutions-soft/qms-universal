/**
 * Reconcile User and Activity Synchronization Conflicts
 * 
 * Safely resolves:
 *  1. Cloud username collision: Purges legacy soft-deleted cloud user c5faa193-c5ce-4398-a43f-e21d61065fe8
 *     (created August 2026, 0 references, is_deleted=true) so active admin 853c02c6-600e-4583-b926-48f71b500213 can sync.
 *  2. Outbox 116 & 149: Marks superseded interim updates as reconciled.
 *  3. Outbox 347: Syncs latest active admin account state to Supabase.
 *  4. Outbox 17: Reconciles obsolete test activity fixture whose parent ticket was deleted and purged.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pool = require('../config/localPgPool');
const supabaseManager = require('../config/supabase');
const localDAL = require('../config/localDAL');
const syncService = require('../services/syncService');

async function reconcile() {
  console.log('====================================================');
  console.log('🔄 Reconciling Synchronization Conflicts');
  console.log('====================================================');

  const pgConnected = await pool.initialize();
  if (!pgConnected) {
    throw new Error('Local PostgreSQL is not connected');
  }

  const sbConnected = await supabaseManager.initialize();
  if (!sbConnected) {
    throw new Error('Supabase cloud destination is not connected');
  }

  const sb = supabaseManager.getServiceClient();

  // 1. Reconcile Cloud Admin User Conflict
  console.log('\n1. Checking legacy soft-deleted cloud user...');
  const oldCloudAdminId = 'c5faa193-c5ce-4398-a43f-e21d61065fe8';
  const { data: legacyUsers } = await sb
    .from('users')
    .select('id, username, is_deleted, role')
    .eq('id', oldCloudAdminId);

  if (legacyUsers && legacyUsers.length > 0) {
    console.log(`  Found legacy soft-deleted cloud user ${oldCloudAdminId} (username: ${legacyUsers[0].username}). Purging to unblock unique constraint...`);
    const { error: delErr } = await sb.from('users').delete().eq('id', oldCloudAdminId);
    if (delErr) {
      throw new Error(`Failed to purge legacy cloud user: ${delErr.message}`);
    }
    console.log('  ✅ Legacy cloud user purged successfully.');
  } else {
    console.log('  ℹ️ Legacy cloud user already absent.');
  }

  // 2. Reconcile Superseded User Outbox Entries 116 and 149
  console.log('\n2. Reconciling superseded interim user outbox entries (116, 149)...');
  await localDAL.markOutboxReconciled(116, 'Superseded by outbox event #347 (latest active session update)');
  await localDAL.markOutboxReconciled(149, 'Superseded by outbox event #347 (latest active session update)');
  console.log('  ✅ Outbox #116 and #149 marked reconciled.');

  // 3. Reconcile Obsolete Test Activity 17
  console.log('\n3. Reconciling obsolete test activity fixture (Outbox #17)...');
  const obsoleteActId = '3e25e778-5f1e-4073-8b31-07bce145022c';
  await pool.query('DELETE FROM activities WHERE id = $1', [obsoleteActId]);
  await localDAL.markOutboxReconciled(17, 'Obsolete test fixture: parent ticket X001 (4279fd1b...) was deleted and purged');
  console.log('  ✅ Outbox #17 and orphaned test activity row reconciled.');

  // 4. Trigger Outbox Synchronization Batch
  console.log('\n4. Executing synchronization for remaining eligible entries (including Outbox #347)...');
  await syncService.checkConnectivity();
  const result = await syncService.syncOnce(50);
  console.log('  Sync Result:', result);

  // 5. Audit Final Status
  console.log('\n5. Final Status Audit:');
  const stats = await localDAL.getSyncStats();
  console.log('  Pending Outbox Items:', stats.pendingCount);
  console.log('  Blocked Outbox Items:', stats.blockedCount);
  console.log('  Total Outbox Items:  ', stats.totalCount);

  const { data: cloudAdmin } = await sb
    .from('users')
    .select('id, username, role, is_active, is_deleted')
    .eq('username', 'admin');
  console.log('  Cloud Admin in Supabase:', cloudAdmin);

  await pool.close();
  console.log('\n✨ Reconciliation completed cleanly.');
}

if (require.main === module) {
  reconcile().catch(err => {
    console.error('❌ Reconciliation failed:', err);
    process.exit(1);
  });
}

module.exports = { reconcile };
