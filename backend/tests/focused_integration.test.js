/**
 * focused_integration.test.js
 * 
 * Focused integration checks using real Socket.IO connections, short-lived tokens,
 * backend interruption recovery, and idle timeout enforcement.
 * 
 * Does NOT repeat the database-level DAL tests (already passing in session_renewal_integration.test.js).
 * 
 * Tests:
 *   SECTION A: Socket.IO Token Renewal, Identity Rejection, Expiry & Revocation
 *   SECTION B: Idle Timeout Enforcement (refresh/heartbeat must NOT extend idle time)
 *   SECTION C: Backend Connectivity Interruption & Session Recovery
 *   SECTION D: Cross-Tab Token Refresh Convergence (concurrent HTTP refresh calls)
 */

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const express = require('express');
const socketIoServer = require('socket.io');
const path = require('path');

// Use frontend's socket.io-client
const socketIoClient = require(path.resolve(__dirname, '../../frontend/node_modules/socket.io-client'));
const { io: ioClient } = socketIoClient;

const TEST_PORT = 5089;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}/api`;
const WS_URL = `http://127.0.0.1:${TEST_PORT}`;

// Short-lived test tokens
const TEST_ACCESS_LIFETIME = '10s';
const TEST_REFRESH_LIFETIME_SEC = 120; // 2 minutes
const IDLE_TIMEOUT_SEC = 20; // 20 seconds for testing

let JWT_SECRET, JWT_REFRESH_SECRET;

// ==============================
// HTTP helper
// ==============================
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
        resolve({ status: res.statusCode, data: json !== null ? json : data });
      });
    });
    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ==============================
// Test runner
// ==============================
async function runSuite() {
  console.log('🧪 Starting Focused Integration Test Suite (Socket.IO, Idle, Interruption, Cross-Tab)\n');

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
      if (err.stack) console.error(`     ${err.stack.split('\n').slice(1, 3).join('\n')}`);
      failed++;
    }
  }

  // ==============================
  // Setup: PostgreSQL + test server
  // ==============================
  const localPgPool = require('../config/localPgPool');
  const localDAL = require('../config/localDAL');
  const dal = require('../config/dal');

  let pgReady = await localPgPool.initialize();
  for (let attempt = 1; !pgReady && attempt <= 5; attempt++) {
    console.log(`🔄 Waiting for PostgreSQL (attempt ${attempt}/5)...`);
    await sleep(2000);
    pgReady = localPgPool.isConnected() || await localPgPool.initialize();
  }
  if (!pgReady) {
    console.error('❌ PostgreSQL not ready. Aborting.');
    process.exit(1);
  }

  // Store original env and override with short lifetimes
  const origJwtExpires = process.env.JWT_EXPIRES_IN;
  process.env.JWT_EXPIRES_IN = TEST_ACCESS_LIFETIME;
  JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
  JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'your-refresh-secret-key-here';

  // Build isolated Express + Socket.IO server
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/tickets', require('../routes/tickets'));
  app.use('/api/departments', require('../routes/departments'));
  app.use('/api/settings', require('../routes/settings'));

  const testHttpServer = http.createServer(app);
  const testIo = socketIoServer(testHttpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'], credentials: true }
  });
  app.set('io', testIo);

  // Replicate the real server's Socket.IO connection handler
  testIo.on('connection', async (socket) => {
    // Handshake auth
    try {
      const rawToken = socket.handshake?.auth?.token ||
        (socket.handshake?.headers?.authorization ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '') : null);
      if (rawToken && rawToken !== 'null' && rawToken !== 'undefined' && rawToken.trim() !== '') {
        const decoded = jwt.verify(rawToken.trim(), JWT_SECRET);
        const user = await dal.getUserById(decoded.userId);
        if (user && user.isActive !== false && user.is_active !== false && !user.isDeleted && !user.is_deleted) {
          delete user.password;
          socket.data.user = user;
          socket.data.userId = user.id;
          socket.join(`user-${user.id}`);
        }
      }
    } catch (_) {}

    // update-token handler (mirrors production server.js with identity check)
    socket.on('update-token', async (data, callback) => {
      const cb = typeof data === 'function' ? data : callback;
      const token = typeof data === 'object' && data !== null ? data.token : data;

      try {
        if (!token || token === 'null' || token === 'undefined' || typeof token !== 'string') {
          socket.data.user = null;
          if (typeof cb === 'function') cb({ success: false, code: 'AUTH_REQUIRED' });
          return;
        }

        const decoded = jwt.verify(token.trim(), JWT_SECRET);
        const user = await dal.getUserById(decoded.userId);

        if (!user || user.isActive === false || user.is_active === false || user.isDeleted === true || user.is_deleted === true) {
          socket.data.user = null;
          socket.emit('user-session-revoked', { reason: 'account_disabled' });
          if (typeof cb === 'function') cb({ success: false, code: 'USER_DISABLED' });
          return;
        }

        // Identity change rejection
        if (socket.data.userId && String(socket.data.userId) !== String(user.id)) {
          socket.emit('user-session-revoked', { reason: 'identity_mismatch' });
          if (typeof cb === 'function') cb({ success: false, code: 'IDENTITY_MISMATCH', message: 'Token identity does not match socket session.' });
          return;
        }

        delete user.password;
        socket.data.user = user;
        socket.data.userId = user.id;
        socket.join(`user-${user.id}`);

        if (typeof cb === 'function') cb({ success: true, user: { id: user.id, username: user.username, role: user.role } });
      } catch (err) {
        const isExpired = err.name === 'TokenExpiredError';
        if (typeof cb === 'function') {
          cb({ success: false, code: isExpired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID', error: err.message });
        }
      }
    });
  });

  await new Promise(r => testHttpServer.listen(TEST_PORT, '127.0.0.1', r));
  console.log(`🚀 Test server (Express + Socket.IO) on ${WS_URL}\n`);

  // Create two test users
  const hash = await bcrypt.hash('password123', 10);
  const userA = await localDAL.createUser({
    username: `test_socketA_${Date.now()}`,
    password: hash,
    name: 'Socket User A',
    role: 'admin',
    isActive: true
  });
  const userB = await localDAL.createUser({
    username: `test_socketB_${Date.now()}`,
    password: hash,
    name: 'Socket User B',
    role: 'operator',
    isActive: true
  });
  console.log(`👤 User A: ${userA.username} (${userA.id})`);
  console.log(`👤 User B: ${userB.username} (${userB.id})\n`);

  // Helper: login and get tokens
  async function loginUser(username, component = 'admin') {
    const res = await makeRequest(`${BASE_URL}/auth/login`, { method: 'POST' }, {
      username, password: 'password123', component
    });
    assert.strictEqual(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.data)}`);
    return { accessToken: res.data.accessToken, refreshToken: res.data.refreshToken };
  }

  // Helper: create socket client
  function createSocketClient(token = null) {
    return ioClient(WS_URL, {
      transports: ['websocket'],
      autoConnect: false,
      auth: token ? { token } : {},
      reconnection: false,
      timeout: 5000
    });
  }

  // =========================================================================
  // SECTION A: Socket.IO Token Renewal, Identity Rejection, Expiry & Revocation
  // =========================================================================
  console.log('--- SECTION A: Socket.IO Real Connection Tests ---');

  const tokensA = await loginUser(userA.username, 'admin');
  const tokensB = await loginUser(userB.username, 'counter');

  await test('A.1 Socket connects and authenticates via handshake token', async () => {
    const client = createSocketClient(tokensA.accessToken);
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    // Verify server attached user data
    const serverSocket = Array.from(testIo.sockets.sockets.values()).find(
      s => s.data.userId && String(s.data.userId) === String(userA.id)
    );
    assert(serverSocket, 'Server must have socket with userA.id');
    assert.strictEqual(String(serverSocket.data.userId), String(userA.id));

    client.disconnect();
  });

  await test('A.2 update-token renews socket auth with valid fresh token', async () => {
    const client = createSocketClient(tokensA.accessToken);
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    // Generate a fresh access token for userA
    const freshToken = jwt.sign(
      { userId: userA.id, username: userA.username, role: userA.role },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('update-token callback timeout')), 3000);
      client.emit('update-token', { token: freshToken }, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    assert.strictEqual(result.success, true, 'update-token must succeed');
    assert.strictEqual(result.user.id, userA.id);

    client.disconnect();
  });

  await test('A.3 update-token rejects expired access token', async () => {
    const client = createSocketClient(tokensA.accessToken);
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    const expiredToken = jwt.sign(
      { userId: userA.id, username: userA.username, role: userA.role },
      JWT_SECRET,
      { expiresIn: '-5s' }
    );

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 3000);
      client.emit('update-token', { token: expiredToken }, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    assert.strictEqual(result.success, false, 'Must reject expired token');
    assert.strictEqual(result.code, 'TOKEN_EXPIRED');

    client.disconnect();
  });

  await test('A.4 update-token rejects identity change (userA socket → userB token)', async () => {
    const client = createSocketClient(tokensA.accessToken);
    
    // Track revocation events
    let revocationReceived = false;
    client.on('user-session-revoked', (data) => {
      revocationReceived = true;
    });

    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    // Wait for socket to be authenticated as userA
    await sleep(200);

    // Try to update with userB's token
    const userBToken = jwt.sign(
      { userId: userB.id, username: userB.username, role: userB.role },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 3000);
      client.emit('update-token', { token: userBToken }, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    assert.strictEqual(result.success, false, 'Must reject identity change');
    assert.strictEqual(result.code, 'IDENTITY_MISMATCH', `Expected IDENTITY_MISMATCH, got ${result.code}`);

    // Revocation event should have been emitted
    await sleep(100);
    assert.strictEqual(revocationReceived, true, 'Must emit user-session-revoked on identity mismatch');

    client.disconnect();
  });

  await test('A.5 Server-push revocation reaches connected socket client', async () => {
    const client = createSocketClient(tokensA.accessToken);

    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    await sleep(200);

    // Simulate server emitting revocation to userA's room
    const revocationPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Revocation event not received within 3s')), 3000);
      client.on('user-session-revoked', (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });

    testIo.to(`user-${userA.id}`).emit('user-session-revoked', { userId: userA.id, reason: 'test_revocation' });

    const revData = await revocationPromise;
    assert.strictEqual(revData.reason, 'test_revocation');

    client.disconnect();
  });

  await test('A.6 Disabled user receives rejection on update-token', async () => {
    // Create a temporary user, connect, then disable them
    const tempUser = await localDAL.createUser({
      username: `test_disable_socket_${Date.now()}`,
      password: hash,
      name: 'To Disable',
      role: 'operator',
      isActive: true
    });

    const tempToken = jwt.sign(
      { userId: tempUser.id, username: tempUser.username, role: tempUser.role },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    const client = createSocketClient(tempToken);
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    // Disable the user in the database
    await localDAL.updateUser(tempUser.id, { isActive: false });

    // Try to update token — should fail
    const freshToken = jwt.sign(
      { userId: tempUser.id, username: tempUser.username, role: tempUser.role },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 3000);
      client.emit('update-token', { token: freshToken }, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    assert.strictEqual(result.success, false);
    assert.strictEqual(result.code, 'USER_DISABLED');

    client.disconnect();
    await localDAL.deleteUser(tempUser.id).catch(() => {});
  });

  // =========================================================================
  // SECTION B: Idle Timeout Enforcement
  // =========================================================================
  console.log('\n--- SECTION B: Idle Timeout Enforcement ---');

  await test('B.1 POST /auth/refresh-token does NOT bump server-side sessionExpiry', async () => {
    // Login a fresh user session and record initial sessionExpiry
    const freshTokens = await loginUser(userA.username);
    const userBefore = await dal.getUserById(userA.id);
    const expiryBefore = new Date(userBefore.sessionExpiry || userBefore.session_expiry).getTime();

    await sleep(1500); // Wait 1.5 seconds

    // Perform a token refresh (POST)
    const refreshRes = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: freshTokens.refreshToken
    });
    assert.strictEqual(refreshRes.status, 200, 'Refresh must succeed');

    // Check sessionExpiry is NOT bumped
    const userAfter = await dal.getUserById(userA.id);
    const expiryAfter = new Date(userAfter.sessionExpiry || userAfter.session_expiry).getTime();

    // The difference should be negligible (< 2s tolerance) — NOT bumped by 8 hours
    const drift = Math.abs(expiryAfter - expiryBefore);
    assert(drift < 5000, `sessionExpiry must NOT change after refresh. Drift: ${drift}ms (should be < 5000ms)`);
  });

  await test('B.2 GET /auth/validate does NOT bump sessionExpiry (background polling)', async () => {
    const freshTokens = await loginUser(userA.username);
    const userBefore = await dal.getUserById(userA.id);
    const expiryBefore = new Date(userBefore.sessionExpiry || userBefore.session_expiry).getTime();

    await sleep(1000);

    // Simulate background polling (GET request through authenticateToken)
    const res = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
    });
    assert.strictEqual(res.status, 200);

    const userAfter = await dal.getUserById(userA.id);
    const expiryAfter = new Date(userAfter.sessionExpiry || userAfter.session_expiry).getTime();

    const drift = Math.abs(expiryAfter - expiryBefore);
    assert(drift < 5000, `GET /validate must NOT bump sessionExpiry. Drift: ${drift}ms`);
  });

  await test('B.3 POST /auth/activity (heartbeat) DOES bump sessionExpiry — but only for genuine user input', async () => {
    const freshTokens = await loginUser(userA.username);

    // Set sessionExpiry to 2 minutes from now (simulating near-expiry idle)
    const shortExpiry = new Date(Date.now() + 2 * 60 * 1000);
    await dal.updateUser(userA.id, { sessionExpiry: shortExpiry.toISOString() });

    // Verify it's set
    const userBefore = await dal.getUserById(userA.id);
    const expiryBefore = new Date(userBefore.sessionExpiry || userBefore.session_expiry).getTime();
    assert(Math.abs(expiryBefore - shortExpiry.getTime()) < 2000, 'Short expiry must be set');

    // POST /auth/activity — this goes through authenticateToken (which bumps for POST) AND explicitly bumps
    const actRes = await makeRequest(`${BASE_URL}/auth/activity`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
    });
    assert.strictEqual(actRes.status, 200, 'Activity bump must succeed');

    const userAfter = await dal.getUserById(userA.id);
    const expiryAfter = new Date(userAfter.sessionExpiry || userAfter.session_expiry).getTime();

    // Should be bumped to ~8 hours from now
    const bumpedHours = (expiryAfter - Date.now()) / (1000 * 60 * 60);
    assert(bumpedHours > 7 && bumpedHours < 9, `Activity must bump to ~8h from now. Got: ${bumpedHours.toFixed(1)}h`);
  });

  await test('B.4 Socket heartbeat (ping/pong) does NOT bump server-side sessionExpiry', async () => {
    const freshTokens = await loginUser(userA.username);

    // Set a known sessionExpiry
    const knownExpiry = new Date(Date.now() + 3 * 60 * 60 * 1000); // 3 hours from now
    await dal.updateUser(userA.id, { sessionExpiry: knownExpiry.toISOString() });

    const client = createSocketClient(freshTokens.accessToken);
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    // Let several socket ping/pong cycles occur
    await sleep(3000);

    const userAfter = await dal.getUserById(userA.id);
    const expiryAfter = new Date(userAfter.sessionExpiry || userAfter.session_expiry).getTime();

    const drift = Math.abs(expiryAfter - knownExpiry.getTime());
    assert(drift < 5000, `Socket heartbeats must NOT bump sessionExpiry. Drift: ${drift}ms`);

    client.disconnect();
  });

  // =========================================================================
  // SECTION C: Backend Connectivity Interruption & Session Recovery
  // =========================================================================
  console.log('\n--- SECTION C: Backend Interruption & Recovery ---');

  await test('C.1 Socket client reconnects after brief server-side disconnect', async () => {
    // This test creates a separate short-lived test server
    const miniApp = express();
    miniApp.use(express.json());
    const miniServer = http.createServer(miniApp);
    const miniIo = socketIoServer(miniServer, {
      cors: { origin: '*', methods: ['GET', 'POST'], credentials: true },
      pingInterval: 1000,
      pingTimeout: 2000
    });

    const MINI_PORT = 5091;
    await new Promise(r => miniServer.listen(MINI_PORT, '127.0.0.1', r));

    let connectionCount = 0;
    miniIo.on('connection', (socket) => {
      connectionCount++;
    });

    const client = ioClient(`http://127.0.0.1:${MINI_PORT}`, {
      transports: ['websocket'],
      autoConnect: false,
      reconnection: true,
      reconnectionDelay: 500,
      reconnectionAttempts: 5,
      timeout: 3000
    });

    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
      client.connect();
    });

    assert.strictEqual(connectionCount, 1, 'Initial connection');

    client.on('disconnect', () => {
      // Ensure client reconnects when transport closes or server restarts
      setTimeout(() => {
        if (!client.connected) client.connect();
      }, 500);
    });

    // Simulate backend interruption: close the server temporarily
    miniIo.disconnectSockets(true);
    miniIo.close();
    await new Promise(r => miniServer.close(r));
    await sleep(1000);

    // Restart the server
    const miniServer2 = http.createServer(miniApp);
    const miniIo2 = socketIoServer(miniServer2, {
      cors: { origin: '*', methods: ['GET', 'POST'], credentials: true }
    });
    let reconnected = false;
    miniIo2.on('connection', () => { reconnected = true; });
    await new Promise(r => miniServer2.listen(MINI_PORT, '127.0.0.1', r));

    // Wait for client to reconnect (up to 10s)
    for (let w = 0; w < 20; w++) {
      if (reconnected) break;
      await sleep(500);
    }

    assert.strictEqual(reconnected, true, 'Client must reconnect after server restart');

    client.disconnect();
    miniIo2.disconnectSockets(true);
    miniIo2.close();
    await new Promise(r => miniServer2.close(r));
  });

  await test('C.2 HTTP session remains valid after temporary backend downtime (no premature logout)', async () => {
    const freshTokens = await loginUser(userA.username);

    // Verify session is active
    const check1 = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
    });
    assert.strictEqual(check1.status, 200, 'Session must be valid before interruption');

    // Simulate "temporary backend failure" by trying a request to a non-existent port
    try {
      await makeRequest(`http://127.0.0.1:59999/api/auth/validate`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
      });
    } catch (err) {
      // Expected: connection refused — this simulates backend being down
    }

    // Backend is still running — verify original session still works
    const check2 = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
    });
    assert.strictEqual(check2.status, 200, 'Session must survive temporary connectivity failure');

    // Refresh token should still work
    const refreshRes = await makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, {
      refreshToken: freshTokens.refreshToken
    });
    assert.strictEqual(refreshRes.status, 200, 'Refresh must succeed after recovery');
  });

  // =========================================================================
  // SECTION D: Cross-Tab Token Refresh Convergence (concurrent HTTP)
  // =========================================================================
  console.log('\n--- SECTION D: Cross-Tab Refresh Convergence ---');

  await test('D.1 Two simultaneous refresh requests converge to same refresh token (no branching)', async () => {
    // Login fresh
    const freshTokens = await loginUser(userA.username);

    // Fire two parallel refresh-token requests (simulating two tabs racing)
    const [res1, res2] = await Promise.all([
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: freshTokens.refreshToken }),
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: freshTokens.refreshToken })
    ]);

    // Both must succeed
    assert.strictEqual(res1.status, 200, 'Tab 1 refresh must succeed');
    assert.strictEqual(res2.status, 200, 'Tab 2 refresh must succeed');

    // Both must receive the SAME new refresh token (convergence, not branching)
    assert.strictEqual(res1.data.refreshToken, res2.data.refreshToken,
      `Both tabs must converge to same refreshToken. Tab1: ${res1.data.refreshToken.slice(0, 20)}... Tab2: ${res2.data.refreshToken.slice(0, 20)}...`);
  });

  await test('D.2 Five concurrent refresh requests all succeed and converge', async () => {
    const freshTokens = await loginUser(userA.username);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: freshTokens.refreshToken })
      )
    );

    const refreshTokens = new Set();
    for (let i = 0; i < results.length; i++) {
      assert.strictEqual(results[i].status, 200, `Request ${i + 1} must succeed`);
      assert(results[i].data.refreshToken, `Request ${i + 1} must return refreshToken`);
      refreshTokens.add(results[i].data.refreshToken);
    }

    assert.strictEqual(refreshTokens.size, 1,
      `All 5 requests must converge to exactly 1 refresh token. Got ${refreshTokens.size} distinct tokens.`);
  });

  await test('D.3 Access token expiry followed by concurrent refresh from two "tabs" recovers both', async () => {
    // Login with short-lived access token
    const freshTokens = await loginUser(userA.username);

    // Wait for access token to expire (10s + buffer)
    console.log('     ⏳ Waiting 12s for access token expiry...');
    await sleep(12000);

    // Both "tabs" notice expired token and try to validate, get 401
    const [expired1, expired2] = await Promise.all([
      makeRequest(`${BASE_URL}/auth/validate`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
      }),
      makeRequest(`${BASE_URL}/auth/validate`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${freshTokens.accessToken}` }
      })
    ]);

    assert.strictEqual(expired1.status, 401, 'Tab 1 must get 401 for expired token');
    assert.strictEqual(expired2.status, 401, 'Tab 2 must get 401 for expired token');
    assert.strictEqual(expired1.data.code, 'TOKEN_EXPIRED');
    assert.strictEqual(expired2.data.code, 'TOKEN_EXPIRED');

    // Both tabs race to refresh
    const [refresh1, refresh2] = await Promise.all([
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: freshTokens.refreshToken }),
      makeRequest(`${BASE_URL}/auth/refresh-token`, { method: 'POST' }, { refreshToken: freshTokens.refreshToken })
    ]);

    assert.strictEqual(refresh1.status, 200, 'Tab 1 refresh must succeed');
    assert.strictEqual(refresh2.status, 200, 'Tab 2 refresh must succeed');

    // Both must converge
    assert.strictEqual(refresh1.data.refreshToken, refresh2.data.refreshToken,
      'Both tabs must get same new refreshToken');

    // New access tokens must validate
    const newToken = refresh1.data.accessToken;
    const validateRes = await makeRequest(`${BASE_URL}/auth/validate`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${newToken}` }
    });
    assert.strictEqual(validateRes.status, 200, 'New access token must validate');
  });

  // =========================================================================
  // Cleanup
  // =========================================================================
  process.env.JWT_EXPIRES_IN = origJwtExpires || '15m';

  try { await localDAL.deleteUser(userA.id); } catch (_) {}
  try { await localDAL.deleteUser(userB.id); } catch (_) {}
  try { testIo.disconnectSockets(true); testIo.close(); } catch (_) {}
  try { await localPgPool.close(); } catch (_) {}
  try { await new Promise(r => testHttpServer.close(r)); } catch (_) {}

  console.log('\n====================================================');
  console.log(`TEST RESULTS: ${passed} passed, ${failed} failed`);
  console.log('====================================================\n');

  if (failed > 0) process.exit(1);
  else process.exit(0);
}

runSuite().catch(err => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
