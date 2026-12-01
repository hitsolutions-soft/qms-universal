const localPgPool = require('../backend/config/localPgPool');
const bcrypt = require('../backend/node_modules/bcryptjs');

async function run() {
  await localPgPool.initialize();
  const pool = localPgPool.getPool();
  const hash = await bcrypt.hash('DispPassword#1', 12);
  await pool.query('UPDATE users SET "password" = $1 WHERE username = $2', [hash, 'dispenser_disp02']);
  console.log('✅ dispenser_disp02 password updated successfully');
  await localPgPool.close();
}

run().catch(console.error);
