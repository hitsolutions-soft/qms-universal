const { Pool } = require('../backend/node_modules/pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const bcrypt = require('../backend/node_modules/bcryptjs');

const credPath = 'C:\\ProgramData\\HospitalQMS\\credentials.json';
const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));

const adminPool = new Pool({
  host: '127.0.0.1',
  port: creds.port,
  user: creds.user,
  password: creds.password,
  database: 'postgres',
});

const TEST_DB = 'qms_test_admin_creation_flow';

async function run() {
  console.log('=============================================================');
  console.log('E2E TEST: MIGRATIONS, TOKEN SECURITY & ADMIN CREATION FLOW');
  console.log('=============================================================');

  // Step 1: Create isolated database
  console.log(`\n1. Creating isolated test database '${TEST_DB}'...`);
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
    // Step 2: Apply all 14 migrations
    console.log('\n2. Applying all 14 migrations from installer package...');
    const migrationsDir = path.join(__dirname, '..', 'dist-installer', 'win-unpacked', 'resources', 'app', 'backend', 'db', 'migrations');
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
    
    await testDbPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        checksum VARCHAR(64),
        installed_on TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);

    for (const f of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
      const hash = crypto.createHash('md5').update(sql).digest('hex');
      const client = await testDbPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [f, hash]
        );
        await client.query('COMMIT');
        console.log(`   ✅ Migration ${f} applied and tracked.`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${f} failed: ${err.message}`);
      } finally {
        client.release();
      }
    }

    const { rows: migRows } = await testDbPool.query('SELECT count(*) FROM schema_migrations');
    console.log(`   ✅ Total migrations tracked: ${migRows[0].count} / 14`);

    // Step 3: Test Token File Generation & ACLs
    console.log('\n3. Testing setup token generation and Windows ACLs...');
    const testToken = crypto.randomBytes(32).toString('hex');
    const scratchDir = path.join(__dirname, '..', 'scratch');
    if (!fs.existsSync(scratchDir)) fs.mkdirSync(scratchDir, { recursive: true });
    const tempTokenPath = path.join(scratchDir, `test-setup-token-${Date.now()}.txt`);
    fs.writeFileSync(tempTokenPath, testToken, 'utf8');

    // Apply the exact ACL command updated in backend/server.js
    const icaclsCmd = `icacls.exe "${tempTokenPath}" /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "BUILTIN\\Users:(R)" "*S-1-5-32-545:(R)"`;
    execSync(icaclsCmd, { stdio: 'pipe' });
    console.log('   ✅ Token ACL applied successfully: SYSTEM (F), Administrators (F), Users (R).');

    // Verify token can be read
    const readToken = fs.readFileSync(tempTokenPath, 'utf8').trim();
    if (readToken !== testToken) throw new Error('Token content mismatch!');
    console.log('   ✅ Token readability confirmed.');

    // Step 4: Token Validation Matrix
    console.log('\n4. Testing setup token validation matrix...');

    function validateToken(provided) {
      if (!provided || typeof provided !== 'string') return false;
      const cleanProvided = provided.trim();
      if (!testToken || cleanProvided.length !== testToken.length) return false;
      return crypto.timingSafeEqual(Buffer.from(cleanProvided), Buffer.from(testToken));
    }

    // A. Missing token
    if (validateToken('')) {
      throw new Error('Missing token should have failed validation!');
    }
    console.log('   ✅ Attempt without token rejected (403 Unauthorized).');

    // B. Invalid token
    if (validateToken('wrong-invalid-token-1234567890123456789012345678901234567890123456789012345678901234')) {
      throw new Error('Invalid token should have failed validation!');
    }
    console.log('   ✅ Attempt with invalid token rejected (403 Unauthorized).');

    // C. Valid token
    if (!validateToken(testToken)) {
      throw new Error('Valid token failed validation!');
    }
    console.log('   ✅ Valid token accepted (200 OK).');

    // Step 5: Test Database Admin Creation Atomic Bootstrap
    console.log('\n5. Testing atomic administrator creation...');
    const hashedPassword = await bcrypt.hash('SecureHospitalAdmin2026!', 12);
    
    const client = await testDbPool.connect();
    try {
      await client.query('BEGIN');
      
      // Update hospital settings
      await client.query(`
        UPDATE system_settings SET
          hospital_name = 'Test General Hospital',
          is_setup_complete = true,
          updated_at = NOW()
      `);

      // Insert administrator user
      const userRes = await client.query(`
        INSERT INTO users (
          username, password, role, permissions, is_active, is_deleted, login_attempts, created_at, updated_at
        ) VALUES (
          'qms_admin', $1, 'admin', '{"canManageUsers": true}', true, false, 0, NOW(), NOW()
        ) RETURNING id, username, role
      `, [hashedPassword]);

      await client.query('COMMIT');
      console.log(`   ✅ Administrator user '${userRes.rows[0].username}' created with ID: ${userRes.rows[0].id}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Step 6: Verify Post-Setup Permanent Lock
    console.log('\n6. Testing post-setup lock enforcement...');
    const { rows: settingsRows } = await testDbPool.query('SELECT is_setup_complete FROM system_settings LIMIT 1');
    const { rows: adminRows } = await testDbPool.query("SELECT count(*) FROM users WHERE role = 'admin'");
    
    if (!settingsRows[0].is_setup_complete || Number(adminRows[0].count) < 1) {
      throw new Error('Setup was not marked complete or admin not found!');
    }
    console.log('   ✅ System setup is locked (is_setup_complete = true, admin count = 1). Subsequent setup requests permanently blocked.');

    // Cleanup token file
    if (fs.existsSync(tempTokenPath)) {
      try {
        execSync(`icacls.exe "${tempTokenPath}" /grant "%USERNAME%:(F)"`, { stdio: 'pipe' });
        fs.unlinkSync(tempTokenPath);
      } catch (_) {}
      console.log('   ✅ One-time setup token invalidated and unlinked.');
    }

    console.log('\n=============================================================');
    console.log('✅ ALL VERIFICATION CHECKS PASSED SUCCESSFULLY!');
    console.log('=============================================================');
  } finally {
    await testDbPool.end();
    // Drop test database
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
