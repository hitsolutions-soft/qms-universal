const localPgPool = require('../backend/config/localPgPool');

async function inspect() {
  await localPgPool.initialize();
  if (!localPgPool.isConnected()) {
    console.log('Failed to connect');
    process.exit(1);
  }

  const ctrCols = await localPgPool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'counters'");
  console.log('Counters columns:', ctrCols.rows.map(r => r.column_name));

  const dispCols = await localPgPool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'displays'");
  console.log('Displays columns:', dispCols.rows.map(r => r.column_name));

  const counters = await localPgPool.query("SELECT id, name, operator_login_token FROM counters LIMIT 5");
  console.log('Counters:', counters.rows);

  const displays = await localPgPool.query("SELECT id, name, view_token FROM displays LIMIT 5");
  console.log('Displays:', displays.rows);

  const dispensers = await localPgPool.query("SELECT id, dispenser_id, name, device_login_token FROM dispensers LIMIT 5");
  console.log('Dispensers:', dispensers.rows);

  process.exit(0);
}

inspect().catch(err => {
  console.error(err);
  process.exit(1);
});
