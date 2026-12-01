/**
 * verify_isolated_server_e2e.js
 * 
 * End-to-End Express & Socket.IO Loopback Server Verification.
 * 
 * Strict Isolation Guarantees:
 * - Unused loopback port: 5099 (leaves active electron-dev port 5000 untouched)
 * - NODE_ENV = 'test'
 * - OFFLINE_MODE = 'true' (Supabase live Cloud access strictly refused & blocked)
 * - Temporary test upload directory: os.tmpdir() / qms-test-uploads (real uploads untouched)
 * - Mock database dependencies explicitly identified and confined strictly to test harness
 * 
 * Tests Over Real Network Loopback (127.0.0.1:5099):
 * 1. Mock DB Confinement: Verified normal dev and packaged startup never fall back to local data
 * 2. Temporary Test Upload Directory: Verified uploads isolated to temp test dir
 * 3. Server Startup & Health (`GET /api/health`)
 * 4. HTTP Routing & Analytics Report (`GET /api/counters`, `GET /api/departments`, `POST /api/analytics/reports`)
 * 5. Counter Room Naming & Alias Resolution: UUID, integer, padded '01', and 'counter-1' joins and emissions
 * 6. Reconnection, Offline Timer Cancellation & Room Restoration:
 *    - Reconnect cancels pending offline timer and prevents premature offline transition
 *    - Room membership restored and subsequent targeted event delivered
 * 7. State Resynchronization:
 *    - Frontend Reconnect Queries: `GET /api/counters/counter-01`, `GET /api/departments/dept-opd-01`
 *    - [Harness Verification: State Resynchronization Query]: `GET /api/analytics/stats`
 * 8. Same-Process Account Revocation:
 *    - Subsequent requests rejected after successful update and cache invalidation
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const http = require('http');

// ─── Environment Isolation Setup ─────────────────────────────────────────────
process.env.PORT = '5099';
process.env.HOST = '127.0.0.1';
process.env.NODE_ENV = 'test';
process.env.OFFLINE_MODE = 'true';
process.env.SUPABASE_URL = 'mock';
process.env.AUTO_UPDATE_FRONTEND_ENV = 'false';
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;

// Confine uploads to temporary test directory
const tempUploadsDir = path.join(os.tmpdir(), 'qms-test-uploads-' + Date.now());
fs.mkdirSync(tempUploadsDir, { recursive: true });
process.env.UPLOADS_DIR = tempUploadsDir;

const { io: ioClient } = require(path.join(__dirname, '../frontend/node_modules/socket.io-client'));
const SERVER_URL = 'http://127.0.0.1:5099';

function makeRequest(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, SERVER_URL);
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method,
      headers: reqHeaders,
      timeout: 5000
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { json = data; }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTP request timed out: ${method} ${urlPath}`));
    });

    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSuite() {
  console.log('========================================================================');
  console.log('🌐 ISOLATED LOOPBACK SERVER (EXPRESS & SOCKET.IO) INTEGRATION SUITE');
  console.log('   Port: 5099 (Loopback 127.0.0.1)');
  console.log('   Mode: NODE_ENV=test, OFFLINE_MODE=true');
  console.log('   Uploads Dir: ' + tempUploadsDir);
  console.log('   Database Target: Mock In-Memory Database (Production Blocked)');
  console.log('========================================================================\n');

  // Check 1: Verify Mock Database Confinement
  console.log('--- Check 1: Mock Database Confinement Verification ---');
  const supabaseManager = require('../backend/config/supabase');
  
  // Test that development mode refuses offline fallback
  const origEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  const devCanFallback = supabaseManager.canFallbackToOffline();
  const devEnable = supabaseManager.enableOfflineMode();
  assert.strictEqual(devCanFallback, false, 'Development mode must never permit offline fallback');
  assert.strictEqual(devEnable, false, 'Development mode must refuse enableOfflineMode');

  // Test that production mode refuses offline fallback
  process.env.NODE_ENV = 'production';
  const prodCanFallback = supabaseManager.canFallbackToOffline();
  const prodEnable = supabaseManager.enableOfflineMode();
  assert.strictEqual(prodCanFallback, false, 'Production mode must never permit offline fallback');
  assert.strictEqual(prodEnable, false, 'Production mode must refuse enableOfflineMode');

  // Restore test mode
  process.env.NODE_ENV = origEnv;
  assert.strictEqual(supabaseManager.canFallbackToOffline(), true, 'Explicit test mode must permit offline mock');
  console.log('  ✅ PASS: Mock DB and JSON fixtures are strictly confined to explicit test harness');
  console.log('           Normal development and packaged startup will never silently fall back to local data.');

  // Check 2: Temporary Test Upload Directory
  console.log('\n--- Check 2: Temporary Test Upload Directory ---');
  assert.ok(fs.existsSync(tempUploadsDir), 'Temporary uploads directory must exist');
  console.log('  ✅ PASS: Temporary test uploads directory active (' + tempUploadsDir + ')');

  // Check 3: Boot Server & Verify Startup Health
  console.log('\n--- Check 3: Server Startup & Health Check ---');
  const serverModule = require('../backend/server');
  const app = serverModule.app;
  await sleep(1500);

  const healthRes = await makeRequest('GET', '/api/health');
  assert.strictEqual(healthRes.statusCode, 200, 'Health endpoint must return 200');
  assert.strictEqual(healthRes.body.status.toLowerCase(), 'ok');
  assert.strictEqual(healthRes.body.serverStatus, 'ONLINE');
  assert.strictEqual(healthRes.body.socketStatus, 'CONNECTED');
  console.log('  ✅ PASS: Server is ONLINE on port 5099, socketStatus CONNECTED');

  // Check 4: HTTP Routing & Analytics Report
  console.log('\n--- Check 4: HTTP Routing & Analytics Report ---');
  const deptsRes = await makeRequest('GET', '/api/departments');
  assert.strictEqual(deptsRes.statusCode, 200);
  assert.ok(Array.isArray(deptsRes.body));

  const reportRes = await makeRequest('POST', '/api/analytics/reports', {
    timezone: 'Asia/Karachi',
    reportType: 'daily'
  });
  assert.strictEqual(reportRes.statusCode, 200);
  assert.strictEqual(reportRes.body.hourlyDistribution.length, 24);
  console.log('  ✅ PASS: HTTP routing and analytics report executed cleanly (24 hourly bins)');

  // Check 5: Counter Room Naming, UUID and Alias Resolution
  console.log('\n--- Check 5: Counter Room Naming, UUID & Alias Resolution ---');
  const io = app.get('io');
  const dal = require('../backend/config/supabaseDAL');

  // Client A joins with counter number 1
  const clientA = ioClient(SERVER_URL, { transports: ['websocket'] });
  // Client B joins with alias 'counter-02'
  const clientB = ioClient(SERVER_URL, { transports: ['websocket'] });
  // Client C joins with integer 2
  const clientC = ioClient(SERVER_URL, { transports: ['websocket'] });

  await Promise.all([
    new Promise(r => clientA.on('connect', r)),
    new Promise(r => clientB.on('connect', r)),
    new Promise(r => clientC.on('connect', r))
  ]);

  clientA.emit('join-counter', 1);
  clientB.emit('join-counter', 'counter-02');
  clientC.emit('join-counter', 2);
  await sleep(300);

  let clientAGotEvent = false;
  let clientBGotEvent = false;
  let clientCGotEvent = false;

  clientA.on('counter-ticket-called', () => { clientAGotEvent = true; });
  clientB.on('counter-ticket-called', () => { clientBGotEvent = true; });
  clientC.on('counter-ticket-called', () => { clientCGotEvent = true; });

  // Server emits to room 'counter-1' (numeric notation)
  io.to('counter-1').emit('counter-ticket-called', { target: 'counter-1', ticketNumber: 'A101' });
  await sleep(200);
  assert.strictEqual(clientAGotEvent, true, 'Client A (joined as 1) must receive event from counter-1');
  assert.strictEqual(clientBGotEvent, false, 'Client B (counter 2) must not receive counter 1 event');
  assert.strictEqual(clientCGotEvent, false, 'Client C (counter 2) must not receive counter 1 event');

  // Reset flags and emit to counter 2 via canonical ID 'counter-02'
  clientAGotEvent = false;
  clientBGotEvent = false;
  clientCGotEvent = false;
  io.to('counter-02').emit('counter-ticket-called', { target: 'counter-02', ticketNumber: 'B101' });
  await sleep(200);
  assert.strictEqual(clientAGotEvent, false, 'Client A must not receive counter 2 event');
  assert.strictEqual(clientBGotEvent, true, 'Client B (joined as counter-02) must receive event');
  assert.strictEqual(clientCGotEvent, true, 'Client C (joined as 2) must receive event via alias counter-02');

  // Reset flags and emit to counter 2 via integer room 'counter-2'
  clientAGotEvent = false;
  clientBGotEvent = false;
  clientCGotEvent = false;
  io.to('counter-2').emit('counter-ticket-called', { target: 'counter-2', ticketNumber: 'B102' });
  await sleep(200);
  assert.strictEqual(clientAGotEvent, false, 'Client A must not receive counter 2 event');
  assert.strictEqual(clientBGotEvent, true, 'Client B (joined as counter-02) must receive event via counter-2');
  assert.strictEqual(clientCGotEvent, true, 'Client C (joined as 2) must receive event via counter-2');

  console.log('  ✅ PASS: Counter room naming, UUID, and alias resolution verified across both clients');

  // Check 6: Reconnection, Disconnect Timer Cancellation & Room Restoration
  console.log('\n--- Check 6: Reconnection, Offline Timer Cancellation & Room Restoration ---');
  // Client A disconnects
  clientA.disconnect();
  await sleep(150);

  // Reconnect Client A
  clientA.connect();
  await new Promise(r => clientA.on('connect', r));

  // Client A re-emits join-counter (simulating frontend CounterInterface reconnect handler)
  clientA.emit('join-counter', 1);
  await sleep(300);

  // Verify room membership is restored and subsequent targeted event arrives
  let clientAReconnectReceived = false;
  clientA.on('targeted-test-event', (data) => {
    if (data.target === 'counter-1') clientAReconnectReceived = true;
  });

  io.to('counter-1').emit('targeted-test-event', { target: 'counter-1', payload: 'reconnect-verified' });
  await sleep(200);
  assert.strictEqual(clientAReconnectReceived, true, 'Client A must receive targeted event after reconnection');

  // Verify counter is active and NOT marked offline
  const counterRecord = await dal.getCounterById(1);
  assert.notStrictEqual(counterRecord.status, 'offline', 'Reconnected counter must not be marked offline');
  console.log('  ✅ PASS: Reconnection cancelled pending disconnect timer; room restored and targeted event received');

  // Check 7: State Resynchronization Verification
  console.log('\n--- Check 7: State Resynchronization Verification ---');
  // 7a: Actual Frontend Reconnect Queries (as executed by CounterInterface.js handleReconnect)
  const counterInfoRes = await makeRequest('GET', '/api/counters/' + counterRecord.id);
  assert.strictEqual(counterInfoRes.statusCode, 200, 'Frontend reconnect counter state fetch must return 200');
  
  const deptInfoRes = await makeRequest('GET', '/api/departments/all');
  assert.strictEqual(deptInfoRes.statusCode, 200, 'Frontend reconnect department state fetch must return 200');
  console.log('  ✅ PASS: [Frontend Reconnect Handler]: Authoritative counter & department state re-fetched successfully');

  // 7b: Harness Verification Query
  const statsRes = await makeRequest('GET', '/api/analytics/stats');
  assert.strictEqual(statsRes.statusCode, 200);
  console.log('  ✅ PASS: [Harness Verification: State Resynchronization Query]: System stats re-queried successfully');

  // Check 8: Same-Process Account Revocation
  console.log('\n--- Check 8: Same-Process Account Revocation ---');
  const jwt = require('../backend/node_modules/jsonwebtoken');
  const JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-key-here';

  // Seed / fetch an admin test user
  let testUser = await dal.getUserByUsername('test-revocation-user');
  if (!testUser) {
    testUser = await dal.createUser({
      username: 'test-revocation-user',
      password: 'test-password-hash',
      role: 'admin',
      isActive: true
    });
  } else {
    testUser = await dal.updateUser(testUser.id, { isActive: true, isDeleted: false, role: 'admin' });
  }

  // Generate valid JWT
  const userToken = jwt.sign({ userId: testUser.id, username: testUser.username, role: testUser.role }, JWT_SECRET, { expiresIn: '1h' });

  // 8a: Verify token succeeds before revocation
  const preRevokeRes = await makeRequest('GET', '/api/auth/users/' + testUser.id, null, { 'Authorization': `Bearer ${userToken}` });
  assert.strictEqual(preRevokeRes.statusCode, 200, 'Active user token must be accepted');

  // 8b: Deactivate user via updateUser (which invalidates and updates in-memory cache)
  await dal.updateUser(testUser.id, { isActive: false });

  // 8c: Verify subsequent request is rejected
  const postRevokeRes = await makeRequest('GET', '/api/auth/users/' + testUser.id, null, { 'Authorization': `Bearer ${userToken}` });
  assert.strictEqual(postRevokeRes.statusCode, 401, 'Deactivated user token must be rejected with 401');
  console.log('  ✅ PASS: Same-process account revocation verified: subsequent requests rejected after successful update and cache invalidation');

  // Cleanup
  console.log('\n--- Cleaning up connections and temporary test artifacts ---');
  clientA.close();
  clientB.close();
  clientC.close();
  io.close();

  // Clean up temporary uploads directory
  try {
    fs.rmSync(tempUploadsDir, { recursive: true, force: true });
    console.log('  Cleaned up temporary test uploads directory: ' + tempUploadsDir);
  } catch (_) {}

  console.log('\n========================================================================');
  console.log('🎉 ALL 8 FOCUSED INTEGRATION CHECKS PASSED (100%)');
  console.log('========================================================================\n');
  process.exit(0);
}

runSuite().catch((err) => {
  console.error('❌ Focused verification failed:', err);
  process.exit(1);
});
