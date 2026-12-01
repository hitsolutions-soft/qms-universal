const localPgPool = require('../backend/config/localPgPool');
const localDAL = require('../backend/config/localDAL');

async function restoreBaseline() {
  await localPgPool.initialize();
  await localPgPool.pool.query(`
    UPDATE head_office_config
    SET service_url = NULL,
        display_name = COALESCE((SELECT hospital_name FROM system_settings LIMIT 1), 'Razi Hospital'),
        enabled = FALSE,
        pairing_status = 'unpaired',
        pairing_code = NULL,
        pairing_token = NULL,
        pairing_expires_at = NULL,
        last_sync_at = NULL,
        last_error = NULL
  `);

  const cfg = await localDAL.getHeadOfficeConfig();
  console.log('✅ Baseline restored in database:');
  console.log(JSON.stringify(cfg, null, 2));
  process.exit(0);
}

restoreBaseline().catch(err => {
  console.error('❌ Failed to restore baseline:', err);
  process.exit(1);
});
