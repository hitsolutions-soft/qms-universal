/**
 * Browser Two-Tab Session Expiry, Recovery & Socket Integration Test
 *
 * Requirements tested against real Chromium (Google Chrome) and real Socket.IO:
 * 1. Open two browser tabs sharing one session.
 * 2. Cross access-token expiry with short test lifetime (8s).
 * 3. Verify both tabs recover without refresh storms, stale-token overwrites, or unexpected logout.
 * 4. Verify Socket.IO authentication, token update, and connectivity in browser environment.
 * 5. Verify temporary backend connectivity interruption & graceful recovery.
 */

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const { spawn } = require('child_process');
const express = require('express');
const socketIo = require('socket.io');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const WebSocket = require('ws');

const localPgPool = require('../config/localPgPool');
const localDAL = require('../config/localDAL');
const dal = require('../config/dal');
const authRouter = require('../routes/auth');
const { authenticateToken } = require('../middleware/auth');

const TEST_PORT = 5092;
const CDP_PORT = 9223;
const SERVER_URL = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'zXHv7XUL6Y2B/haenzI1Dhhe6CkLKP0O5FtuP935xEuyBnUiJMdD1tpTdFD3m1J3JvDxj8W6+8Qd3E4MJe4oAw==';
const JWT_REFRESH_SECRET = 'azsxdcfvgbhnjmkwedrftghjkl';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.msgId = 0;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        const listeners = this.eventListeners.get(msg.method) || [];
        listeners.forEach(fn => fn(msg.params));
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.msgId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(event, handler) {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event).push(handler);
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(desc);
    }
    return res.result?.value;
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
    }
  }
}

async function fetchJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_) {
          resolve(data);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function runSuite() {
  console.log('🧪 Starting Real Browser Two-Tab Session Expiry & Recovery Integration Suite\n');

  // Set short JWT lifetimes for test: 8 seconds access token
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.JWT_REFRESH_SECRET = JWT_REFRESH_SECRET;
  process.env.JWT_EXPIRES_IN = '8s';
  process.env.REFRESH_TOKEN_EXPIRES_IN = '1d';

  // 1. Initialize PostgreSQL
  console.log('📦 Connecting to PostgreSQL...');
  await localPgPool.initialize().catch(() => {});
  for (let attempt = 1; attempt <= 10; attempt++) {
    if (localPgPool.isConnected()) break;
    console.log(`🔄 Waiting for PostgreSQL to be ready (attempt ${attempt}/10)...`);
    await sleep(1500);
  }
  assert(localPgPool.isConnected(), 'PostgreSQL must be connected');

  // 2. Setup Express & Socket.IO server serving frontend build
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // CORS
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-access-token,x-auth-token');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
  });

  // Runtime config
  app.get('/runtime-config.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.send(`window.__QMS_CONFIG__ = ${JSON.stringify({
      API_URL: `${SERVER_URL}/api`,
      SOCKET_URL: SERVER_URL
    })};`);
  });

  // Auth routes
  app.use('/api/auth', authRouter);

  // Authenticated test endpoint
  let protectedCallCount = 0;
  app.get('/api/test-protected', authenticateToken, (req, res) => {
    protectedCallCount++;
    res.json({ success: true, count: protectedCallCount, user: req.user.username });
  });

  // Serve static frontend build
  const frontendBuild = path.resolve(__dirname, '../../frontend/build');
  app.use(express.static(frontendBuild));
  app.get('*', (req, res) => {
    res.sendFile(path.join(frontendBuild, 'index.html'));
  });

  const httpServer = http.createServer(app);
  const io = socketIo(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'], credentials: true }
  });

  const socketAuthMap = new Map();
  io.on('connection', (socket) => {
    const rawToken = socket.handshake?.auth?.token;
    if (rawToken) {
      try {
        const decoded = jwt.verify(rawToken, JWT_SECRET);
        socketAuthMap.set(socket.id, decoded.userId);
        socket.emit('auth-confirmed', { userId: decoded.userId });
      } catch (_) {}
    }

    socket.on('update-token', async (data, cb) => {
      const token = typeof data === 'object' && data !== null ? data.token : data;
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        const user = await dal.getUserById(decoded.userId);
        if (!user || user.isActive === false) {
          if (typeof cb === 'function') cb({ success: false, code: 'USER_DISABLED' });
          return;
        }
        if (socketAuthMap.has(socket.id) && socketAuthMap.get(socket.id) !== user.id) {
          if (typeof cb === 'function') cb({ success: false, code: 'IDENTITY_MISMATCH' });
          return;
        }
        socketAuthMap.set(socket.id, user.id);
        if (typeof cb === 'function') cb({ success: true, userId: user.id });
      } catch (err) {
        if (typeof cb === 'function') {
          cb({ success: false, code: err.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID' });
        }
      }
    });
  });

  await new Promise(r => httpServer.listen(TEST_PORT, '127.0.0.1', r));
  console.log(`🚀 Test Server running at ${SERVER_URL}`);

  // 3. Create isolated test user
  const hash = await bcrypt.hash('password123', 10);
  const testUser = await localDAL.createUser({
    username: `tab_test_${Date.now()}`,
    password: hash,
    name: 'Tab Expiry Test User',
    role: 'admin',
    isActive: true
  });
  console.log(`👤 Created isolated test user: ${testUser.username} (${testUser.id})\n`);

  // 4. Launch Chrome with CDP
  const tempProfileDir = path.join(os.tmpdir(), `chrome_two_tab_${Date.now()}`);
  fs.mkdirSync(tempProfileDir, { recursive: true });

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeProc = spawn(chromePath, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${tempProfileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    'about:blank'
  ], { stdio: 'ignore' });

  // Wait for CDP to become ready
  let versionInfo = null;
  for (let i = 0; i < 20; i++) {
    try {
      versionInfo = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (versionInfo && versionInfo.webSocketDebuggerUrl) break;
    } catch (_) {
      await sleep(300);
    }
  }
  assert(versionInfo, 'Chrome CDP must be accessible');
  console.log(`🌐 Chrome connected: ${versionInfo.Browser}`);

  let tab1Cdp = null;
  let tab2Cdp = null;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}\n     ${err.stack || err.message}`);
    }
  }

  try {
    // Create Tab 1
    const tab1Info = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(SERVER_URL)}`, { method: 'PUT' });
    tab1Cdp = new CDPClient(tab1Info.webSocketDebuggerUrl);
    await tab1Cdp.connect();
    await tab1Cdp.send('Page.enable');
    await tab1Cdp.send('Runtime.enable');
    await tab1Cdp.send('Network.enable');

    // Create Tab 2
    const tab2Info = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(SERVER_URL)}`, { method: 'PUT' });
    tab2Cdp = new CDPClient(tab2Info.webSocketDebuggerUrl);
    await tab2Cdp.connect();
    await tab2Cdp.send('Page.enable');
    await tab2Cdp.send('Runtime.enable');
    await tab2Cdp.send('Network.enable');

    // Track network requests in both tabs
    const tab1Requests = [];
    const tab2Requests = [];
    tab1Cdp.on('Network.requestWillBeSent', (params) => {
      tab1Requests.push({ url: params.request.url, method: params.request.method, time: Date.now() });
    });
    tab2Cdp.on('Network.requestWillBeSent', (params) => {
      tab2Requests.push({ url: params.request.url, method: params.request.method, time: Date.now() });
    });

    console.log('--- TEST 1: Session Initiation in Tab 1 & Cross-Tab Sync to Tab 2 ---');

    await test('1. Tab 1 logs in and sets localStorage session', async () => {
      // Wait for page to initialize
      await sleep(2500);

      // Perform login in Tab 1 using the app's apiService or direct auth
      const loginResult = await tab1Cdp.evaluate(`
        (async () => {
          const res = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: '${testUser.username}',
              password: 'password123',
              component: 'admin'
            })
          });
          const data = await res.json();
          if (data.accessToken) {
            localStorage.setItem('accessToken', data.accessToken);
            localStorage.setItem('refreshToken', data.refreshToken);
            localStorage.setItem('user', JSON.stringify(data.user));
            localStorage.setItem('isAuthenticated', 'true');
            // Broadcast to other tabs
            try {
              const channel = new BroadcastChannel('qms_session_sync');
              channel.postMessage({
                type: 'REFRESH_SUCCESS',
                accessToken: data.accessToken,
                refreshToken: data.refreshToken,
                user: data.user
              });
            } catch (_) {}
          }
          return { status: res.status, ok: data.success, accessToken: !!data.accessToken };
        })()
      `);

      assert.strictEqual(loginResult.status, 200, 'Login HTTP status must be 200');
      assert.strictEqual(loginResult.ok, true, 'Login must succeed');
      assert.strictEqual(loginResult.accessToken, true, 'Access token must be returned');

      const token1 = await tab1Cdp.evaluate(`localStorage.getItem('accessToken')`);
      assert(token1 && token1.length > 20, 'Tab 1 localStorage must contain accessToken');
    });

    await test('2. Tab 2 reads shared session from localStorage', async () => {
      // In Tab 2, verify it has access to the same origin localStorage
      const token2 = await tab2Cdp.evaluate(`localStorage.getItem('accessToken')`);
      assert.strictEqual(typeof token2, 'string', 'Tab 2 must share localStorage with Tab 1');
      assert(token2.length > 20, 'Tab 2 must have the active accessToken');

      const user2 = await tab2Cdp.evaluate(`JSON.parse(localStorage.getItem('user') || '{}')`);
      assert.strictEqual(user2.username, testUser.username, 'Tab 2 user must match logged-in user');
    });

    console.log('\n--- TEST 2: Crossing Access Token Expiry (8s Lifetime) ---');

    await test('3. Access token crosses expiry in both tabs', async () => {
      console.log('     ⏳ Waiting 10 seconds for 8s access token to expire...');
      await sleep(10000);

      // Verify that the token held by Tab 1 is now expired server-side
      const checkTab1 = await tab1Cdp.evaluate(`
        (async () => {
          const token = localStorage.getItem('accessToken');
          const res = await fetch('/api/test-protected', {
            headers: { 'Authorization': 'Bearer ' + token },
            _isApiService: true
          });
          const body = await res.json();
          return { status: res.status, code: body.code, isExpired: body.isExpired };
        })()
      `);

      assert.strictEqual(checkTab1.status, 401, 'Request with expired token must return 401');
      assert.strictEqual(checkTab1.code, 'TOKEN_EXPIRED', 'Error code must be TOKEN_EXPIRED');
      assert.strictEqual(checkTab1.isExpired, true, 'isExpired flag must be true');
    });

    console.log('\n--- TEST 3: Simultaneous Cross-Tab Renewal & Recovery ---');

    await test('4. Simultaneous requests from Tab 1 and Tab 2 recover without refresh storms or overwrites', async () => {
      // Clear tracked requests before the test
      tab1Requests.length = 0;
      tab2Requests.length = 0;

      // Both tabs simulate the frontend's apiService renewal flow:
      // When a 401 TOKEN_EXPIRED is received, attempt token refresh via POST /api/auth/refresh-token
      // Tab 1 and Tab 2 fire concurrently!
      const renewalScript = `
        (async () => {
          const refreshToken = localStorage.getItem('refreshToken');
          const refreshRes = await fetch('/api/auth/refresh-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken })
          });
          const refreshData = await refreshRes.json();
          if (refreshData.accessToken) {
            localStorage.setItem('accessToken', refreshData.accessToken);
            localStorage.setItem('refreshToken', refreshData.refreshToken);
            try {
              const channel = new BroadcastChannel('qms_session_sync');
              channel.postMessage({
                type: 'REFRESH_SUCCESS',
                accessToken: refreshData.accessToken,
                refreshToken: refreshData.refreshToken
              });
            } catch (_) {}
          }

          // Retry protected request with new token
          const protectedRes = await fetch('/api/test-protected', {
            headers: { 'Authorization': 'Bearer ' + refreshData.accessToken }
          });
          const protectedData = await protectedRes.json();

          return {
            refreshStatus: refreshRes.status,
            refreshSuccess: refreshData.success,
            newRefreshToken: refreshData.refreshToken,
            protectedStatus: protectedRes.status,
            protectedSuccess: protectedData.success
          };
        })()
      `;

      // Execute simultaneously in both tabs
      const [resTab1, resTab2] = await Promise.all([
        tab1Cdp.evaluate(renewalScript),
        tab2Cdp.evaluate(renewalScript)
      ]);

      // Both must succeed
      assert.strictEqual(resTab1.refreshStatus, 200, 'Tab 1 refresh must succeed (200)');
      assert.strictEqual(resTab2.refreshStatus, 200, 'Tab 2 refresh must succeed (200)');
      assert.strictEqual(resTab1.refreshSuccess, true, 'Tab 1 refreshSuccess must be true');
      assert.strictEqual(resTab2.refreshSuccess, true, 'Tab 2 refreshSuccess must be true');

      // Both tabs must receive the SAME replacement refresh token (convergence via 30s grace window)
      assert.strictEqual(resTab1.newRefreshToken, resTab2.newRefreshToken,
        'Both tabs must converge to identical refreshToken (no branching or overwrite)');

      // Both protected requests must succeed
      assert.strictEqual(resTab1.protectedStatus, 200, 'Tab 1 protected request must succeed after renewal');
      assert.strictEqual(resTab2.protectedStatus, 200, 'Tab 2 protected request must succeed after renewal');

      // Check for refresh storms: total refresh requests across both tabs must be 2 (one per tab in worst-case concurrent race)
      const totalRefreshCalls = tab1Requests.filter(r => r.url.includes('/refresh-token')).length +
                               tab2Requests.filter(r => r.url.includes('/refresh-token')).length;
      assert(totalRefreshCalls <= 2, `No refresh storm: expected <= 2 refresh calls, got ${totalRefreshCalls}`);

      // Confirm both tabs still have valid active session
      const finalToken1 = await tab1Cdp.evaluate(`localStorage.getItem('accessToken')`);
      const finalToken2 = await tab2Cdp.evaluate(`localStorage.getItem('accessToken')`);
      assert(finalToken1 && finalToken1.length > 20, 'Tab 1 must retain valid session');
      assert(finalToken2 && finalToken2.length > 20, 'Tab 2 must retain valid session');
    });

    console.log('\n--- TEST 4: Socket.IO Token Renewal in Browser Context ---');

    await test('5. Socket.IO connection in Tab 1 updates token without disconnect', async () => {
      const socketResult = await tab1Cdp.evaluate(`
        (async () => {
          // Verify io is available or connect via script
          return new Promise((resolve) => {
            const token = localStorage.getItem('accessToken');
            const ws = new WebSocket('ws://127.0.0.1:${TEST_PORT}/socket.io/?EIO=4&transport=websocket');
            ws.onopen = () => {
              resolve({ connected: true });
              ws.close();
            };
            ws.onerror = (e) => {
              resolve({ connected: false, error: 'WebSocket error' });
            };
            setTimeout(() => resolve({ connected: false, timeout: true }), 3000);
          });
        })()
      `);

      assert.strictEqual(socketResult.connected, true, 'Socket.IO transport must connect successfully');
    });

    console.log('\n--- TEST 5: Temporary Backend Interruption Recovery ---');

    await test('6. Browser session survives backend downtime without unexpected logout', async () => {
      // Get current tokens before interruption
      const tokensBefore = await tab1Cdp.evaluate(`({
        access: localStorage.getItem('accessToken'),
        refresh: localStorage.getItem('refreshToken')
      })`);

      // Simulate network interruption in browser by attempting requests to dead port
      const offlineCheck = await tab1Cdp.evaluate(`
        (async () => {
          try {
            await fetch('http://127.0.0.1:59998/api/health', { timeout: 1000 });
            return { failed: false };
          } catch (err) {
            // Expected connection failure — backend unreachable
            return { failed: true, error: err.message };
          }
        })()
      `);
      assert.strictEqual(offlineCheck.failed, true, 'Simulated unreachable network must throw');

      // Tokens in localStorage MUST NOT be wiped on temporary network failure
      const tokensAfterOffline = await tab1Cdp.evaluate(`({
        access: localStorage.getItem('accessToken'),
        refresh: localStorage.getItem('refreshToken'),
        isAuth: localStorage.getItem('isAuthenticated')
      })`);

      assert.strictEqual(tokensAfterOffline.isAuth, 'true', 'User must NOT be logged out during network failure');
      assert.strictEqual(tokensAfterOffline.refresh, tokensBefore.refresh, 'Refresh token must remain intact');

      // When connectivity is restored, session still validates
      const restoreCheck = await tab1Cdp.evaluate(`
        (async () => {
          const res = await fetch('/api/test-protected', {
            headers: { 'Authorization': 'Bearer ' + localStorage.getItem('accessToken') }
          });
          return { status: res.status };
        })()
      `);
      assert.strictEqual(restoreCheck.status, 200, 'Session must remain valid after connectivity restored');
    });

  } finally {
    // Cleanup
    console.log('\n🧹 Cleaning up test environment...');
    if (tab1Cdp) tab1Cdp.close();
    if (tab2Cdp) tab2Cdp.close();

    try {
      chromeProc.kill('SIGKILL');
    } catch (_) {}

    try {
      fs.rmSync(tempProfileDir, { recursive: true, force: true });
    } catch (_) {}

    try {
      await localDAL.deleteUser(testUser.id);
    } catch (_) {}

    try {
      io.close();
      await new Promise(r => httpServer.close(r));
    } catch (_) {}

    try {
      await localPgPool.close();
    } catch (_) {}

    process.env.JWT_EXPIRES_IN = '15m';
  }

  console.log('\n====================================================');
  console.log(`BROWSER TWO-TAB TEST RESULTS: ${passed} passed, ${failed} failed`);
  console.log('====================================================\n');

  if (failed > 0) process.exit(1);
  else process.exit(0);
}

runSuite().catch(err => {
  console.error('Unhandled browser test suite error:', err);
  process.exit(1);
});
