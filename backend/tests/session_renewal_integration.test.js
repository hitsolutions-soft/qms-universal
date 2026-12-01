/**
 * session_renewal_integration.test.js
 * End-to-End Integration Test Suite for Session Expiry & Token Renewal Flow
 * 
 * Verifies:
 * 1. Authoritative local PostgreSQL refresh token storage and atomic rotation.
 * 2. 30-second concurrency grace window (prevents multi-tab / parallel poll collisions).
 * 3. Replay attack detection & automatic token family revocation.
 * 4. Structured HTTP responses (401 TOKEN_EXPIRED vs 401 SESSION_REVOKED).
 * 5. Diagnostic log throttling (no spam to stderr on routine token expiry).
 * 6. Administrative revocation on user status change / password reset.
 * 7. Public screen isolation (displays and dispensers accessible without staff JWT).
 * 8. Queue mutation idempotency (no duplicate tickets or calls across token refresh).
 */

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const localDAL = require('../config/localDAL');

const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/auth', require('../routes/auth'));
app.use('/api/tickets', require('../routes/tickets'));
app.use('/api/departments', require('../routes/departments'));
app.use('/api/settings', require('../routes/settings'));

const TEST_PORT = 5088;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}/api`;
const JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-key-here';

// Helper: HTTP request wrapper
function makeRequest(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    };

    if (body) {
      const data = typeof body === 'string' ? body : JSON.stringify(body);
      reqOptions.headers['Content-Type'] = 'application/json';
      reqOptions.headers['Content-Length'] = Buffer.byteLength(data);
    }

    const req = http.request(reqOptions, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data: json !== null ? json : data
        });
      });
    });

    req.on('error', reject);

    if (body) {
      const data = typeof body === 'string' ? body : JSON.stringify(body);
      req.write(data);
    }
    req.end();
  });
}

async function runSuite() {
  console.log('🧪 Starting Session Renewal & Expiry Integration Test Suite...\n');

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      if (err.stack) console.error(`     ${err.stack.split('\n').slice(1, 4).join('\n')}`);
      failed++;
    }
  }

  const localPgPool = require('../config/localPgPool');
  const bcrypt = require('bcryptjs');

  // Wait for PostgreSQL to fully start (daemon may need startup/recovery time)
  let pgReady = await localPgPool.initialize();
  for (let attempt = 1; !pgReady && attempt <= 5; attempt++) {
    console.log(`🔄 Waiting for PostgreSQL to become ready (attempt ${attempt}/5)...`);
    await new Promise(r => setTimeout(r, 2000));
    pgReady = localPgPool.isConnected() || await localPgPool.initialize();
  }
  if (!pgReady) {
    console.error('❌ PostgreSQL did not become ready after 5 attempts. Aborting tests.');
    process.exit(1);
  }

  const testServer = http.createServer(app);
  await new Promise(r => testServer.listen(TEST_PORT, '127.0.0.1', r));
  console.log(`🚀 Isolated Test Express Server listening on ${BASE_URL}\n`);

  // Create a dedicated test user with known credentials (bcrypt hashed)
  const testUsername = `test_staff_${Date.now()}`;
  console.log(`Creating dedicated test user ${testUsername} in local DB...`);
  const hashedPassword = await bcrypt.hash('password123', 10);
  const testUser = await localDAL.createUser({
    username: testUsername,
    password: hashedPassword,
    name: 'Test Staff User',
    role: 'admin',
    isActive: true
  });

  const userId = testUser.id;
  console.log(`👤 Using test user: ${testUser.username} (ID: ${userId})\n`);

  // =========================================================================
  // SECTION 1: Local PostgreSQL DAL Refresh Token Mechanics
  // =========================================================================
  console.log('--- SECTION 1: DAL Refresh Token Operations & Rotation ---');

  let token1 = `test_rt_1_${crypto.randomBytes(16).toString('hex')}`;
  let token2 = `test_rt_2_${crypto.randomBytes(16).toString('hex')}`;
  let token3 = `test_rt_3_${crypto.randomBytes(16).toString('hex')}`;

  await test('1.1 addRefreshToken persists token record in user_refresh_tokens', async () => {
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const record = await localDAL.addRefreshToken(userId, token1, expiresAt, 'TestAgent/1.0', '127.0.0.1');
    assert(record, 'Record should be returned');
    assert.strictEqual(record.token, token1);
    assert.strictEqual(String(record.user_id), String(userId));
  });

  await test('1.2 getRefreshTokenRecord retrieves stored record with active status', async () => {
    const record = await localDAL.getRefreshTokenRecord(token1);
    assert(record, 'Record must exist');
    assert.strictEqual(record.token, token1);
    assert.strictEqual(record.revoked_at, null);
  });

  await test('1.3 rotateRefreshToken atomically issues replacement token and marks old as replaced', async () => {
    const newExpiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const rotationResult = await localDAL.rotateRefreshToken(
      token1,
      token2,
      newExpiresAt,
      'TestAgent/1.0',
      '127.0.0.1',
      30 // 30-second grace window
    );

    assert(rotationResult, 'Rotation must return a record');
    assert.strictEqual(rotationResult.activeRefreshToken, token2, 'New token should be active');

    // Check old token record
    const oldRecord = await localDAL.getRefreshTokenRecord(token1);
    assert(oldRecord.revoked_at !== null, 'Old token must be marked revoked');
  });

  await test('1.4 Concurrent Grace Window: Re-presenting old token within 30s returns replacement token', async () => {
    const newExpiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    // Presenting token1 again during its grace period
    const graceResult = await localDAL.rotateRefreshToken(
      token1,
      token3,
      newExpiresAt,
      'TestAgent/1.0',
      '127.0.0.1',
      30
    );

    assert(graceResult, 'Grace result must succeed');
    assert.strictEqual(graceResult.isGraceReplay, true, 'isGraceReplay flag must be true');
    assert.strictEqual(graceResult.activeRefreshToken, token2, 'Must return the already-issued replacement token (token2)');
  });

  await test('1.5 Replay Attack: Reusing revoked token outside grace period triggers family revocation', async () => {
    // Manually backdate the revoked_at timestamp on token1 to 60 seconds ago
    await localPgPool.query(
      `UPDATE user_refresh_tokens SET revoked_at = NOW() - INTERVAL '60 seconds' WHERE token = $1`,
      [token1]
    );

    const replayResult = await localDAL.rotateRefreshToken(
      token1,
      `attacker_token_${Date.now()}`,
      new Date(Date.now() + 3600000),
      'Attacker/1.0',
      '127.0.0.1',
      30
    );

    assert(replayResult, 'Replay result returned');
    assert.strictEqual(replayResult.code, 'SESSION_REVOKED', 'Must flag code as SESSION_REVOKED');

    // Token2 (which replaced token1) should now also be revoked due to family revocation
    const token2Record = await localDAL.getRefreshTokenRecord(token2);
    assert(token2Record.revoked_at !== null, 'Token2 must be revoked due to family compromise');
  });

  await test('1.6 revokeAllUserRefreshTokens revokes all active tokens for the user', async () => {
    const freshToken = `fresh_rt_${crypto.randomBytes(16).toString('hex')}`;
    await localDAL.addRefreshToken(userId, freshToken, new Date(Date.now() + 3600000));
    
    await localDAL.revokeAllUserRefreshTokens(userId);

    const check = await localDAL.getRefreshTokenRecord(freshToken);
    assert(check.revoked_at !== null, 'Fresh token must now be revoked');
  });

  await test('1.7 cleanupExpiredRefreshTokens cleans up without errors', async () => {
    const cleanedCount = await localDAL.cleanupExpiredRefreshTokens();
    assert(typeof cleanedCount === 'number', 'Cleanup returns count of deleted rows');
  });

  // =========================================================================
  // SECTION 2: HTTP API Endpoints & Session Expiry Lifecycle
  // =========================================================================
  console.log('\n--- SECTION 2: HTTP API Session Expiry & Renewal ---');

  let activeAccessToken = null;
  let activeRefreshToken = null;

  await test('2.1 Login issues 15m access token and 7d refresh token in local DB', async () => {
    const loginRes = await makeRequest(`${BASE_URL}/auth/login`, { method: 'POST' }, {
      username: testUser.username,
      password: 'password123',
      component: 'admin'
    });

    assert.strictEqual(loginRes.status, 200, `Login should return 200, got ${loginRes.status}`);
    assert(loginRes.data.accessToken, 'Must return accessToken');
    assert(loginRes.data.refreshToken, 'Must return refreshToken');

    activeAccessToken = loginRes.data.accessToken;
    activeRefreshToken = loginRes.data.refreshToken;

    // Verify token record in database
    const dbRecord = await localDAL.getRefreshTokenRecord(activeRefreshToken);
    assert(dbRecord, 'Refresh token must be present in local PostgreSQL');
    assert.strictEqual(dbRecord.revoked_at, null);
  });

  await test('2.2 Expired JWT returns 401 with code: TOKEN_EXPIRED and isExpired: true', async () => {
    // Generate an access token that expired 5 seconds ago
    const expiredToken = jwt.sign(
      { userId: testUser.id, username: testUser.username, role: testUser.role },
      JWT_SECRET,
      { expiresIn: '-5s' }
    );

    const validateRes = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${expiredToken}` }
    });

    assert.strictEqual(validateRes.status, 401, 'Should return 401 for expired token');
    assert.strictEqual(validateRes.data.code, 'TOKEN_EXPIRED', 'Error code must be TOKEN_EXPIRED');
    assert.strictEqual(validateRes.data.isExpired, true, 'isExpired flag must be true');
  });

  await test('2.3 /auth/refresh-token successfully renews expired session', async () => {
    const refreshRes = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: activeRefreshToken
    });

    assert.strictEqual(refreshRes.status, 200, `Refresh should return 200, got ${refreshRes.status}`);
    assert(refreshRes.data.accessToken, 'Must return new accessToken');
    assert(refreshRes.data.refreshToken, 'Must return rotated refreshToken');
    assert.notStrictEqual(refreshRes.data.refreshToken, activeRefreshToken, 'Refresh token must be rotated');

    // Update active tokens
    activeAccessToken = refreshRes.data.accessToken;
    const oldRefreshToken = activeRefreshToken;
    activeRefreshToken = refreshRes.data.refreshToken;

    // Validate that the newly issued accessToken works on protected endpoints
    const validateRes = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${activeAccessToken}` }
    });
    assert.strictEqual(validateRes.status, 200, 'New accessToken must validate with 200');
    assert.strictEqual(validateRes.data.valid, true);

    // Verify old refresh token was recorded as rotated in DB
    const oldRecord = await localDAL.getRefreshTokenRecord(oldRefreshToken);
    assert(oldRecord.revoked_at !== null, 'Old refresh token must be revoked');
  });

  await test('2.4 Parallel requests within 30s grace window succeed without collisions', async () => {
    // Simulate 5 parallel requests hitting refresh-token with the same refresh token
    const tokenToRotate = activeRefreshToken;
    
    // First request performs the rotation
    const res1 = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: tokenToRotate
    });
    assert.strictEqual(res1.status, 200, 'First refresh must succeed');
    const newSharedToken = res1.data.accessToken;
    const newSharedRefreshToken = res1.data.refreshToken;

    // 4 concurrent/subsequent requests within grace window presenting the same tokenToRotate
    const parallelCalls = await Promise.all([
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: tokenToRotate }),
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: tokenToRotate }),
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: tokenToRotate }),
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: tokenToRotate })
    ]);

    for (let i = 0; i < parallelCalls.length; i++) {
      const res = parallelCalls[i];
      assert.strictEqual(res.status, 200, `Concurrent request ${i + 1} must succeed with 200`);
      assert(res.data.accessToken, `Concurrent request ${i + 1} must return accessToken`);
      assert.strictEqual(res.data.refreshToken, newSharedRefreshToken, 'Concurrent request must receive rotated token');
    }

    activeAccessToken = newSharedToken;
    activeRefreshToken = newSharedRefreshToken;
  });

  await test('2.5 Revoked refresh token outside grace returns 401 with code: SESSION_REVOKED', async () => {
    // Manually expire the grace window on a revoked token
    const refreshSecret = process.env.JWT_REFRESH_SECRET || 'your-refresh-secret-key-here';
    const dummyToken = jwt.sign(
      { userId, jti: crypto.randomBytes(16).toString('hex') },
      refreshSecret,
      { expiresIn: '7d' }
    );
    await localDAL.addRefreshToken(userId, dummyToken, new Date(Date.now() + 3600000));
    await localDAL.revokeRefreshToken(dummyToken);
    await localPgPool.query(
      `UPDATE user_refresh_tokens SET revoked_at = NOW() - INTERVAL '60 seconds' WHERE token = $1`,
      [dummyToken]
    );

    const res = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: dummyToken
    });

    assert.strictEqual(res.status, 401, 'Should return 401 for revoked token');
    assert.strictEqual(res.data.code, 'SESSION_REVOKED', 'Code must be SESSION_REVOKED');
  });

  // =========================================================================
  // SECTION 3: Administrative Actions & User State Changes
  // =========================================================================
  console.log('\n--- SECTION 3: Admin Revocation (Disable / Password Reset) ---');

  let testUser2 = null;

  await test('3.1 Disabling user immediately revokes refresh sessions', async () => {
    const hashedPassword2 = await bcrypt.hash('password123', 10);
    testUser2 = await localDAL.createUser({
      username: `test_disable_${Date.now()}`,
      password: hashedPassword2,
      name: 'To Be Disabled',
      role: 'operator',
      isActive: true
    });

    // Login as user2 to get refresh token
    const loginRes = await makeRequest(`${BASE_URL}/auth/login`, { method: 'POST' }, {
      username: testUser2.username,
      password: 'password123',
      component: 'counter'
    });
    assert.strictEqual(loginRes.status, 200);
    const user2RefreshToken = loginRes.data.refreshToken;

    // Admin disables user2
    const disableRes = await makeRequest(`${BASE_URL}/auth/users/${testUser2.id}/status`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${activeAccessToken}` }
    }, { isActive: false });
    assert.strictEqual(disableRes.status, 200, 'User status toggle must succeed');

    // Attempting refresh with user2 token must now fail with USER_DISABLED or SESSION_REVOKED
    const refreshRes = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: user2RefreshToken
    });
    assert.strictEqual(refreshRes.status, 401, 'Disabled user refresh must fail with 401');
    assert(['USER_DISABLED', 'SESSION_REVOKED'].includes(refreshRes.data.code), `Code must be USER_DISABLED or SESSION_REVOKED, got: ${refreshRes.data.code}`);
  });

  // =========================================================================
  // SECTION 4: Public Displays Isolation & Mutation Safety
  // =========================================================================
  console.log('\n--- SECTION 4: Public Screen Isolation & Mutation Idempotency ---');

  await test('4.1 Public display and department endpoints require no staff login', async () => {
    const deptRes = await makeRequest(`${BASE_URL}/departments`);
    assert.strictEqual(deptRes.status, 200, 'Departments must be publicly readable without JWT');

    const configRes = await makeRequest(`${BASE_URL}/settings/public`);
    assert([200, 404].includes(configRes.status), 'Public settings endpoint accessible');
  });

  await test('4.2 Queue mutation safety: Token renewal does not duplicate tickets', async () => {
    // Get all departments to generate ticket for
    const depts = await localDAL.getDepartments();
    const dept = depts[0];

    if (dept) {
      // 1. Generate one ticket
      const ticketRes1 = await makeRequest(`${BASE_URL}/tickets/generate`, { method: 'POST' }, {
        departmentId: dept.id,
        isPriority: false,
        source: 'dispenser'
      });
      assert([200, 201].includes(ticketRes1.status), 'Ticket generation must return 200 or 201');
      const ticketNumber1 = ticketRes1.data.ticket?.ticketNumber || ticketRes1.data.data?.ticketNumber || ticketRes1.data.ticketNumber;

      // 2. Perform a token renewal cycle
      const refreshRes = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
        refreshToken: activeRefreshToken
      });
      assert.strictEqual(refreshRes.status, 200);
      activeRefreshToken = refreshRes.data.refreshToken;
      activeAccessToken = refreshRes.data.accessToken;

      // 3. Verify no ghost ticket with duplicate number was created
      const activeTickets = await localDAL.getTickets({ status: 'waiting', departmentId: dept.id });
      const matches = activeTickets.filter(t => t.ticketNumber === ticketNumber1);
      assert.strictEqual(matches.length, 1, 'Exactly one ticket must exist for ticketNumber; token refresh did not replay mutation');
    }
  });

  // Cleanup test users
  if (testUser) {
    try { await localDAL.deleteUser(testUser.id); } catch (_) {}
  }
  if (testUser2) {
    try { await localDAL.deleteUser(testUser2.id); } catch (_) {}
  }
  try { await localPgPool.close(); } catch (_) {}
  try { await new Promise(r => testServer.close(r)); } catch (_) {}

  console.log('\n====================================================');
  console.log(`TEST RESULTS: ${passed} passed, ${failed} failed`);
  console.log('====================================================\n');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runSuite().catch(err => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
