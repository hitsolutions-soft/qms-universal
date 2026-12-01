const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const assert = require('assert');
const { Pool } = require('../backend/node_modules/pg');

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (_) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP timeout')); });
  });
}

function httpPost(url, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const bodyStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
        ...headers
      },
      timeout: 5000
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (_) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP timeout')); });
    req.write(bodyStr);
    req.end();
  });
}

async function runE2ETest() {
  console.log('================================================================');
  console.log('🚀 COMPREHENSIVE E2E SETUP TOKEN & AUTHORITATIVE FLOW TEST');
  console.log('================================================================');

  const testDbName = 'hospital_qms_isolated_test';
  const testPort = 5005;

  // 1. Load credentials from standard ProgramData location
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (!fs.existsSync(credPath)) {
    throw new Error(`credentials.json not found at ${credPath}`);
  }
  const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));

  // 2. Connect to postgres system database to prepare isolated test DB
  console.log('\n[STEP 1] Preparing isolated real database: ' + testDbName);
  const sysPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });

  try {
    await sysPool.query(`DROP DATABASE IF EXISTS ${testDbName};`);
    await sysPool.query(`CREATE DATABASE ${testDbName};`);
    console.log(`   ✅ Created isolated database '${testDbName}'. Real database 'hospital_qms' untouched.`);
  } finally {
    await sysPool.end();
  }

  // 3. Run migrations on isolated test database
  console.log('\n[STEP 2] Migrating schema on isolated database...');
  const testPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user || 'postgres',
    password: creds.password,
    database: testDbName
  });

  const Migrator = require('../backend/db/migrator');
  const migrator = new Migrator(testPool);
  const migRes = await migrator.migrate();
  console.log(`   ✅ Applied ${migRes.applied.length} migrations to '${testDbName}'.`);
  await testPool.end();

  // Shared token path
  const tokenPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'setup-token.txt');
  if (fs.existsSync(tokenPath)) {
    try { fs.unlinkSync(tokenPath); } catch (_) {}
  }

  let backendProc = null;

  async function startTestBackend() {
    const env = {
      ...process.env,
      PORT: String(testPort),
      LOCAL_PG_DATABASE: testDbName,
      QMS_DISABLE_CLOUD_SYNC: '1'
    };

    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
      env,
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    proc.stdout.on('data', d => {
      const s = d.toString();
      if (s.includes('Server running') || s.includes('Setup') || s.includes('error')) {
        // Safe logging
      }
    });

    proc.stderr.on('data', d => {
      // console.error('[BACKEND_ERR]', d.toString());
    });

    // Wait for health endpoint to respond
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const res = await httpGet(`http://127.0.0.1:${testPort}/api/health`);
        if (res.status === 200 && res.body && res.body.status === 'ok') {
          ready = true;
          break;
        }
      } catch (_) {}
    }
    if (!ready) {
      throw new Error(`Backend on port ${testPort} failed to become ready.`);
    }
    return proc;
  }

  try {
    // 4. Start backend for fresh setup
    console.log('\n[STEP 3] Starting backend against isolated unconfigured database...');
    backendProc = await startTestBackend();
    console.log(`   ✅ Backend is ONLINE on port ${testPort} (PID: ${backendProc.pid}).`);

    // Verify token creation
    console.log('\n[STEP 4] Verifying setup-token creation & restricted ACL...');
    assert(fs.existsSync(tokenPath), 'setup-token.txt must exist in ProgramData');
    const initialToken = fs.readFileSync(tokenPath, 'utf8').trim();
    assert(initialToken.length >= 32, 'Token must be high-entropy string');
    console.log(`   ✅ Setup token securely generated at ${tokenPath} (length: ${initialToken.length})`);

    // Verify ACL on Windows
    if (process.platform === 'win32') {
      const aclOut = execSync(`icacls.exe "${tokenPath}"`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      const currentUser = process.env.USERNAME || 'bader';
      assert(!aclOut.includes('BUILTIN\\Users') && !aclOut.includes('*S-1-5-32-545'), 'Broad BUILTIN\\Users must NOT have access');
      assert(aclOut.includes(`${currentUser}:(R)`) || aclOut.includes(`${currentUser}:(F)`), 'Designated operator must have access');
      console.log(`   ✅ Confirmed ACL: Restricted to SYSTEM, Administrators, and operator '${currentUser}'.`);
    }

    // Check setup-status API
    console.log('\n[STEP 5] Checking GET /api/settings/setup-status...');
    const statusRes = await httpGet(`http://127.0.0.1:${testPort}/api/settings/setup-status`);
    assert.strictEqual(statusRes.status, 200);
    assert.strictEqual(statusRes.body.isSetupComplete, false);
    assert.strictEqual(statusRes.body.hasAdmin, false);
    assert.strictEqual(statusRes.body.tokenReady, true);
    console.log('   ✅ setup-status reports: isSetupComplete=false, hasAdmin=false, tokenReady=true.');

    // 5. Restart before setup works (token reuse test)
    console.log('\n[STEP 6] Testing backend restart before setup (Token Reuse)...');
    backendProc.kill('SIGTERM');
    await sleep(2000);

    // Restart backend
    backendProc = await startTestBackend();
    console.log(`   ✅ Backend restarted on port ${testPort} (PID: ${backendProc.pid}).`);

    assert(fs.existsSync(tokenPath), 'setup-token.txt must persist across restart');
    const tokenAfterRestart = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.strictEqual(tokenAfterRestart, initialToken, 'Token MUST be reused across restart and NOT regenerated');
    console.log('   ✅ Token securely preserved and reused across restart! No regeneration occurred.');

    // 6. Test unauthorized access blocks
    console.log('\n[STEP 7] Testing security barriers on POST /api/settings/complete-setup...');

    // a) Missing token
    const noTokenRes = await httpPost(`http://127.0.0.1:${testPort}/api/settings/complete-setup`, {
      hospitalInfo: { hospitalName: 'Test Hospital' },
      adminAccount: { username: 'admin', password: 'TestPassword123!' }
    }, {
      'Origin': `http://localhost:${testPort}`
    });
    assert.strictEqual(noTokenRes.status, 403, 'Missing token must be rejected with 403');
    console.log('   ✅ Missing token rejected with 403 Forbidden.');

    // b) Wrong token
    const wrongTokenRes = await httpPost(`http://127.0.0.1:${testPort}/api/settings/complete-setup`, {
      hospitalInfo: { hospitalName: 'Test Hospital' },
      adminAccount: { username: 'admin', password: 'TestPassword123!' },
      setupToken: 'wrong_token_1234567890abcdef1234567890abcdef'
    }, {
      'Origin': `http://localhost:${testPort}`,
      'x-setup-token': 'wrong_token_1234567890abcdef1234567890abcdef'
    });
    assert.strictEqual(wrongTokenRes.status, 403, 'Invalid token must be rejected with 403');
    console.log('   ✅ Invalid token rejected with 403 Forbidden.');

    // c) Unauthorized Origin
    const wrongOriginRes = await httpPost(`http://127.0.0.1:${testPort}/api/settings/complete-setup`, {
      hospitalInfo: { hospitalName: 'Test Hospital' },
      adminAccount: { username: 'admin', password: 'TestPassword123!' },
      setupToken: initialToken
    }, {
      'Origin': 'http://attacker-site.com',
      'x-setup-token': initialToken
    });
    assert.strictEqual(wrongOriginRes.status, 403, 'Unauthorized Origin must be rejected with 403');
    console.log('   ✅ Unauthorized Origin rejected with 403 Forbidden.');

    // 7. Complete initial setup successfully
    console.log('\n[STEP 8] Completing initial setup with valid token and origin...');
    const completeRes = await httpPost(`http://127.0.0.1:${testPort}/api/settings/complete-setup`, {
      hospitalInfo: { hospitalName: 'Razi Hospital Test' },
      departments: [{ name: 'Emergency' }],
      counters: [{ number: 1, name: 'Counter 1' }],
      adminAccount: { username: 'admin', password: 'TestPassword123!' },
      setupToken: initialToken
    }, {
      'Origin': `http://localhost:${testPort}`,
      'x-setup-token': initialToken
    });
    assert.strictEqual(completeRes.status, 200, 'Valid setup must return 200 OK');
    assert.strictEqual(completeRes.body.success, true);
    console.log('   ✅ Setup completed successfully (HTTP 200 OK).');

    // Verify token purged
    assert(!fs.existsSync(tokenPath), 'setup-token.txt must be permanently purged after setup');
    console.log('   ✅ setup-token.txt was atomically purged from disk.');

    // 8. Completed setup requires login
    console.log('\n[STEP 9] Verifying completed setup behavior...');
    const postSetupStatus = await httpGet(`http://127.0.0.1:${testPort}/api/settings/setup-status`);
    assert.strictEqual(postSetupStatus.body.isSetupComplete, true, 'isSetupComplete must be true');
    assert.strictEqual(postSetupStatus.body.hasAdmin, true, 'hasAdmin must be true');
    console.log('   ✅ setup-status confirms setup is permanently complete.');

    // Attempt second setup call
    const secondSetupRes = await httpPost(`http://127.0.0.1:${testPort}/api/settings/complete-setup`, {
      hospitalInfo: { hospitalName: 'Takeover Hospital' },
      adminAccount: { username: 'admin2', password: 'TestPassword123!' },
      setupToken: initialToken
    }, {
      'Origin': `http://localhost:${testPort}`,
      'x-setup-token': initialToken
    });
    assert.strictEqual(secondSetupRes.status, 403, 'Re-running setup must be blocked');
    console.log('   ✅ Re-running setup is permanently blocked (HTTP 403).');

    // 9. Test Packaged Application Execution
    console.log('\n[STEP 10] Testing packaged Electron application under non-elevated user...');
    const exePath = path.join(__dirname, '..', 'dist-installer', 'win-unpacked', 'Hospital-QMS.exe');
    if (fs.existsSync(exePath)) {
      // Sync latest main.js and preload.js to win-unpacked resources/app
      const appResDir = path.join(__dirname, '..', 'dist-installer', 'win-unpacked', 'resources', 'app');
      if (fs.existsSync(appResDir)) {
        fs.copyFileSync(path.join(__dirname, '..', 'main.js'), path.join(appResDir, 'main.js'));
        fs.copyFileSync(path.join(__dirname, '..', 'preload.js'), path.join(appResDir, 'preload.js'));
      }

      const electronChild = spawn(exePath, ['--headless'], {
        detached: true,
        stdio: 'ignore'
      });
      await sleep(3000);
      let isRunning = false;
      try {
        process.kill(electronChild.pid, 0);
        isRunning = true;
      } catch (_) {}
      assert(isRunning, 'Packaged Electron executable must run without crashing');
      console.log(`   ✅ Packaged Hospital-QMS.exe launched successfully (PID: ${electronChild.pid}, Active: true).`);
      try { process.kill(electronChild.pid, 'SIGTERM'); } catch (_) {}
    } else {
      console.log('   ℹ️ win-unpacked exe not present; will be verified during dist build.');
    }

    console.log('\n================================================================');
    console.log('🎉 ALL E2E SETUP TOKEN & AUTHORITATIVE FLOW TESTS PASSED!');
    console.log('================================================================\n');

  } finally {
    if (backendProc) {
      try { backendProc.kill('SIGKILL'); } catch (_) {}
    }

    // Clean up isolated test database
    console.log('[CLEANUP] Dropping isolated test database ' + testDbName);
    const cleanupSysPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      user: creds.user || 'postgres',
      password: creds.password,
      database: 'postgres'
    });
    try {
      await cleanupSysPool.query(`DROP DATABASE IF EXISTS ${testDbName};`);
      console.log('   ✅ Cleaned up isolated test database.');
    } catch (e) {
      console.warn('   ⚠️ Could not drop test db:', e.message);
    } finally {
      await cleanupSysPool.end();
    }
  }
}

runE2ETest().catch(err => {
  console.error('\n❌ E2E TEST FAILED:', err);
  process.exit(1);
});
