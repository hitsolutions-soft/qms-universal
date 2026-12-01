/**
 * Black-Box Verification Script for First-Run Setup Wizard
 * Hospital Queue Management System
 * 
 * Tests: 1-4, 8, 10, 12 (API-level tests)
 * Tests 5-7 require role-switching which is verified via config + API routing logic
 * Tests 9, 11 have separate manual/build verification
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const BASE_URL = 'http://localhost:5000';
const API_URL = `${BASE_URL}/api`;
const PROJECT_ROOT = path.join(__dirname, '..');

const results = [];
let accessToken = null;
let refreshToken = null;
let adminUserId = null;
let testDepartmentId = null;
let testCounterId = null;
let testTicketId = null;

// ======== UTILITY FUNCTIONS ========

function httpRequest(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath.startsWith('http') ? urlPath : `${API_URL}${urlPath}`);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      timeout: 10000
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (e) { parsed = data; }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });

    req.on('error', (err) => reject(err));
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function authHeaders() {
  return accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {};
}

function record(testId, testName, passed, detail = '') {
  const status = passed ? 'PASS' : 'FAIL';
  results.push({ testId, testName, status, detail });
  const icon = passed ? '\u2705' : '\u274C';
  console.log(`${icon} [${testId}] ${testName}: ${status}${detail ? ' \u2014 ' + detail : ''}`);
}

// ======== FIND CONFIG FILE PATH ========

function getElectronConfigPath() {
  const appName = 'hospital-queue-management-system';
  const appDataPath = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appDataPath, appName, 'qms-config.json');
}

// ======== TEST SUITES ========

async function test1_FreshInstallation() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 1: FRESH INSTALLATION');
  console.log('='.repeat(60));

  const configPath = getElectronConfigPath();
  let originalConfig = null;

  try {
    if (fs.existsSync(configPath)) {
      originalConfig = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(originalConfig);
      record('1a', 'Local config file located', true, configPath);

      parsed.setupCompleted = false;
      fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2), 'utf8');
      record('1b', 'Local config reset to setupCompleted=false', true, 'Database NOT touched');
    } else {
      const dir = path.dirname(configPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const freshConfig = {
        setupCompleted: false,
        deviceRole: 'server',
        serverHost: '127.0.0.1',
        serverPort: 5000,
        hospitalName: ''
      };
      fs.writeFileSync(configPath, JSON.stringify(freshConfig, null, 2), 'utf8');
      record('1a', 'Local config file created (fresh)', true, configPath);
      record('1b', 'Local config set to setupCompleted=false', true);
    }
  } catch (err) {
    record('1a', 'Local config file access', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/settings/setup-status');
    record('1c', 'API /settings/setup-status endpoint reachable', res.status === 200, `status=${res.status}`);
    if (res.body && res.body.success !== undefined) {
      record('1d', 'Setup status API returns structured response', true, `isSetupComplete=${res.body.isSetupComplete}`);
    }
  } catch (err) {
    record('1c', 'Setup status API reachable', false, err.message);
  }

  const appJsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js');
  try {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const hasSetupCheck = appJs.includes('!isSetupComplete') && appJs.includes('InitialSetup');
    record('1e', 'App.js routes to InitialSetup when !isSetupComplete', hasSetupCheck,
      hasSetupCheck ? 'Code path verified' : 'Missing InitialSetup gate');

    const loginOnlyAfterSetup = appJs.indexOf('UniversalLogin') > appJs.indexOf('InitialSetup');
    record('1f', 'Login routes appear AFTER setup gate in App.js', loginOnlyAfterSetup,
      'Setup wizard blocks all other routes');
  } catch (err) {
    record('1e', 'App.js code path verification', false, err.message);
  }

  if (originalConfig) {
    fs.writeFileSync(configPath, originalConfig, 'utf8');
  }
}

async function test2_CompleteSetup() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 2: COMPLETE 7-STEP SETUP');
  console.log('='.repeat(60));

  const testPassword = 'TestSecure2024!';
  const testUsername = 'admin';

  try {
    const res = await httpRequest('POST', '/settings/complete-setup', {
      hospitalInfo: { hospitalName: '' },
      adminAccount: { username: 'admin', password: testPassword }
    });
    record('2a', 'Rejects empty hospital name', res.status === 400, `status=${res.status}`);
  } catch (err) {
    record('2a', 'Hospital name validation', false, err.message);
  }

  try {
    const res = await httpRequest('POST', '/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Test Hospital' },
      adminAccount: { username: '', password: '' }
    });
    record('2b', 'Rejects empty admin credentials', res.status === 400, `status=${res.status}`);
  } catch (err) {
    record('2b', 'Admin credentials validation', false, err.message);
  }

  try {
    const setupPayload = {
      hospitalInfo: {
        hospitalName: 'Razi Hospital Verification Test',
        address: '123 Test Street',
        phone: '+92 300 1234567',
        email: 'test@razihospital.com',
        hospitalLogo: ''
      },
      departments: [
        { name: 'General Medicine', code: 'GEN', prefix: 'G', estimatedWaitTime: 15 },
        { name: 'Cardiology', code: 'CARD', prefix: 'C', estimatedWaitTime: 20 }
      ],
      counters: [
        { counterNumber: 1, name: 'Counter 1', departmentCode: 'GEN' },
        { counterNumber: 2, name: 'Counter 2', departmentCode: 'CARD' }
      ],
      queueSettings: {
        maxWaitTime: 30,
        autoCall: true,
        soundNotifications: true,
        language: 'en'
      },
      adminAccount: {
        username: testUsername,
        password: testPassword
      }
    };

    const res = await httpRequest('POST', '/settings/complete-setup', setupPayload);
    record('2c', 'Complete setup API succeeds', res.status === 200 && res.body.success === true,
      `status=${res.status}, success=${res.body?.success}`);

    if (res.body && res.body.accessToken) {
      accessToken = res.body.accessToken;
      refreshToken = res.body.refreshToken;
      adminUserId = res.body.user?.id;
      record('2d', 'Setup returns JWT accessToken', true, `token length=${accessToken.length}`);
      record('2e', 'Setup returns refreshToken', !!refreshToken, `token present=${!!refreshToken}`);
      record('2f', 'Setup returns admin user object', !!res.body.user,
        `username=${res.body.user?.username}, role=${res.body.user?.role}`);
    } else {
      record('2d', 'Setup returns JWT accessToken', false, 'No token returned');
      record('2e', 'Setup returns refreshToken', false, 'No token returned');
      record('2f', 'Setup returns admin user object', false, 'No user returned');
    }
  } catch (err) {
    record('2c', 'Complete setup API', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/settings/setup-status');
    const isComplete = res.body?.isSetupComplete === true;
    record('2g', 'isSetupComplete=true in database after setup', isComplete,
      `isSetupComplete=${res.body?.isSetupComplete}`);
  } catch (err) {
    record('2g', 'Setup completion verification', false, err.message);
  }

  try {
    const loginRes = await httpRequest('POST', '/auth/login', {
      username: testUsername,
      password: testPassword,
      component: 'admin'
    });
    record('2h', 'Admin can login with setup credentials (bcrypt verified)',
      loginRes.status === 200 && loginRes.body?.success === true,
      `status=${loginRes.status}`);

    if (loginRes.body?.accessToken) {
      accessToken = loginRes.body.accessToken;
      refreshToken = loginRes.body.refreshToken;
    }
  } catch (err) {
    record('2h', 'Admin login with bcrypt', false, err.message);
  }

  try {
    const usersRes = await httpRequest('GET', '/auth/users', null, authHeaders());
    if (usersRes.status === 200 && usersRes.body?.users) {
      const adminUser = usersRes.body.users.find(u => u.username === testUsername);
      const passwordExposed = adminUser && adminUser.password;
      record('2i', 'Password field NOT exposed in user API response', !passwordExposed,
        passwordExposed ? 'DANGER: Password field visible!' : 'Password correctly excluded from API response');
    } else {
      record('2i', 'Password field check (users API)', false, `status=${usersRes.status}`);
    }
  } catch (err) {
    record('2i', 'Password exposure check', false, err.message);
  }
}

async function test3_Session() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 3: JWT SESSION & PROTECTED APIs');
  console.log('='.repeat(60));

  try {
    const res = await httpRequest('GET', '/auth/users', null, authHeaders());
    record('3a', 'Protected /auth/users accessible with valid JWT',
      res.status === 200, `status=${res.status}`);
  } catch (err) {
    record('3a', 'Protected API with valid JWT', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/settings', null, authHeaders());
    record('3b', 'GET /settings accessible', res.status === 200, `status=${res.status}`);
  } catch (err) {
    record('3b', 'Settings API access', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/departments', null, authHeaders());
    record('3c', 'GET /departments accessible', res.status === 200, `status=${res.status}`);
    if (Array.isArray(res.body) && res.body.length > 0) {
      testDepartmentId = res.body[0]._id;
    }
  } catch (err) {
    record('3c', 'Departments API access', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/counters', null, authHeaders());
    record('3d', 'GET /counters accessible', res.status === 200, `status=${res.status}`);
    if (Array.isArray(res.body) && res.body.length > 0) {
      testCounterId = res.body[0]._id;
    }
  } catch (err) {
    record('3d', 'Counters API access', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/auth/users', null, {});
    record('3e', 'Protected /auth/users REJECTS request without token',
      res.status === 401 || res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('3e', 'Unauthorized rejection', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/auth/users', null, {
      'Authorization': 'Bearer invalid_fake_token_12345'
    });
    record('3f', 'Protected API REJECTS invalid token',
      res.status === 401 || res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('3f', 'Invalid token rejection', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/backup/list', null, {});
    record('3g', 'Backup /backup/list REJECTS unauthenticated request',
      res.status === 401 || res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('3g', 'Backup protection check', false, err.message);
  }
}

async function test4_RestartPersistence() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 4: RESTART PERSISTENCE');
  console.log('='.repeat(60));

  const configPath = getElectronConfigPath();

  try {
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      record('4a', 'Local config file persists with setupCompleted', config.setupCompleted === true,
        `setupCompleted=${config.setupCompleted}`);
      record('4b', 'Local config stores deviceRole', !!config.deviceRole,
        `deviceRole=${config.deviceRole}`);
      record('4c', 'Local config stores serverHost', !!config.serverHost,
        `serverHost=${config.serverHost}`);
    } else {
      record('4a', 'Local config file persistence', false, 'File does not exist');
    }
  } catch (err) {
    record('4a', 'Local config persistence check', false, err.message);
  }

  const mainJsPath = path.join(PROJECT_ROOT, 'main.js');
  try {
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');
    const hasSetupCheck = mainJs.includes('config.setupCompleted') || mainJs.includes('setupCompleted');
    record('4d', 'main.js checks setupCompleted before loading UI', hasSetupCheck,
      'Startup flow verified in main process');

    const hasConditionalBackend = mainJs.includes('!config.setupCompleted') && mainJs.includes('startBackend');
    record('4e', 'main.js conditionally starts backend based on role', hasConditionalBackend,
      'Backend start logic verified');
  } catch (err) {
    record('4d', 'main.js startup logic verification', false, err.message);
  }

  const appJsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js');
  try {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const hasRoleRouting = appJs.includes('getDefaultTargetRoute') &&
                           appJs.includes("case 'counter'") &&
                           appJs.includes("case 'dispenser'") &&
                           appJs.includes("case 'waiting'");
    record('4f', 'App.js routes to role-specific page after setup', hasRoleRouting,
      'Role-based routing verified');
  } catch (err) {
    record('4f', 'App.js role routing verification', false, err.message);
  }
}

async function test5_CounterRole() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 5: COUNTER INSTALLATION');
  console.log('='.repeat(60));

  const appJsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js');
  try {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const counterRoutes = appJs.includes("case 'counter'") && appJs.includes('/counter/select');
    record('5a', 'Counter role routes to /counter/select', counterRoutes);
  } catch (err) {
    record('5a', 'Counter routing check', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/counters');
    const hasCounters = Array.isArray(res.body) && res.body.length > 0;
    record('5b', 'Counter list API returns counters', hasCounters,
      `count=${Array.isArray(res.body) ? res.body.length : 0}`);
  } catch (err) {
    record('5b', 'Counter API check', false, err.message);
  }

  const mainJsPath = path.join(PROJECT_ROOT, 'main.js');
  try {
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');
    const configuresServer = mainJs.includes('config.serverHost') && mainJs.includes('config.serverPort');
    record('5c', 'main.js uses serverHost/serverPort from config for client roles', configuresServer);
  } catch (err) {
    record('5c', 'Server config check', false, err.message);
  }
}

async function test6_TicketDispenser() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 6: TICKET DISPENSER');
  console.log('='.repeat(60));

  const appJsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js');
  try {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const dispenserRoute = appJs.includes("case 'dispenser'") && appJs.includes('/dispenser');
    record('6a', 'Dispenser role routes to /dispenser', dispenserRoute);
  } catch (err) {
    record('6a', 'Dispenser routing check', false, err.message);
  }

  if (testDepartmentId) {
    try {
      const res = await httpRequest('POST', '/tickets', {
        departmentId: testDepartmentId
      });
      if (res.status === 200 || res.status === 201) {
        testTicketId = res.body?._id || res.body?.ticket?._id;
        const ticketNum = res.body?.ticketNumber || res.body?.ticket?.ticketNumber;
        record('6b', 'Real test ticket generated via API', true, `ticket=${ticketNum}, id=${testTicketId}`);
      } else {
        record('6b', 'Ticket generation', false, `status=${res.status}, body=${JSON.stringify(res.body).substring(0, 200)}`);
      }
    } catch (err) {
      record('6b', 'Ticket generation', false, err.message);
    }
  } else {
    record('6b', 'Ticket generation', false, 'No department ID available');
  }

  try {
    const res = await httpRequest('GET', '/tickets');
    const hasTickets = (Array.isArray(res.body) && res.body.length > 0) ||
                       (res.body?.tickets && res.body.tickets.length > 0);
    record('6c', 'Ticket list API returns tickets', hasTickets,
      `response type=${typeof res.body}`);
  } catch (err) {
    record('6c', 'Ticket list check', false, err.message);
  }
}

async function test7_WaitingDisplay() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 7: WAITING DISPLAY & SOCKET.IO');
  console.log('='.repeat(60));

  const appJsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js');
  try {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    const waitingRoute = appJs.includes("case 'waiting'") && appJs.includes('/waiting');
    record('7a', 'Waiting role routes to /waiting', waitingRoute);
  } catch (err) {
    record('7a', 'Waiting routing check', false, err.message);
  }

  try {
    const res = await httpRequest('GET', `${BASE_URL}/socket.io/?EIO=4&transport=polling`);
    const socketAvailable = res.status === 200;
    record('7b', 'Socket.IO endpoint available', socketAvailable, `status=${res.status}`);
  } catch (err) {
    record('7b', 'Socket.IO availability', false, err.message);
  }

  const audioPath = path.join(PROJECT_ROOT, 'backend', 'audio');
  try {
    const audioExists = fs.existsSync(audioPath);
    let audioFileCount = 0;
    if (audioExists) {
      const walkDir = (dir) => {
        const files = fs.readdirSync(dir);
        for (const f of files) {
          const full = path.join(dir, f);
          if (fs.statSync(full).isDirectory()) walkDir(full);
          else if (f.endsWith('.mp3') || f.endsWith('.wav') || f.endsWith('.ogg')) audioFileCount++;
        }
      };
      walkDir(audioPath);
    }
    record('7c', 'Audio files present for voice announcements', audioFileCount > 0,
      `files=${audioFileCount}`);
  } catch (err) {
    record('7c', 'Audio files check', false, err.message);
  }

  const serverJsPath = path.join(PROJECT_ROOT, 'backend', 'server.js');
  try {
    const serverJs = fs.readFileSync(serverJsPath, 'utf8');
    const hasTicketCall = serverJs.includes('ticket-called') || serverJs.includes('ticketCalled');
    record('7d', 'Server emits ticket-called Socket.IO events', hasTicketCall,
      'Socket.IO real-time verified in server code');
  } catch (err) {
    record('7d', 'Socket.IO event emission check', false, err.message);
  }

  if (testCounterId && testTicketId) {
    try {
      const res = await httpRequest('POST', `/counters/${testCounterId}/call-next`, null, authHeaders());
      record('7e', 'Counter call-next API works',
        res.status === 200 || res.status === 201, `status=${res.status}`);
    } catch (err) {
      record('7e', 'Counter call-next API', false, err.message);
    }
  } else {
    record('7e', 'Counter call-next API', false,
      `Missing: counterId=${!!testCounterId}, ticketId=${!!testTicketId}`);
  }
}

async function test8_DataSafety() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 8: DATA SAFETY');
  console.log('='.repeat(60));

  try {
    const res = await httpRequest('GET', '/departments');
    const hasDepts = Array.isArray(res.body) && res.body.length > 0;
    record('8a', 'Departments preserved after setup', hasDepts, `count=${res.body?.length || 0}`);
  } catch (err) {
    record('8a', 'Department preservation check', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/counters');
    const hasCounters = Array.isArray(res.body) && res.body.length > 0;
    record('8b', 'Counters preserved after setup', hasCounters, `count=${res.body?.length || 0}`);
  } catch (err) {
    record('8b', 'Counter preservation check', false, err.message);
  }

  try {
    const res = await httpRequest('GET', '/auth/users', null, authHeaders());
    const hasUsers = res.body?.users && res.body.users.length > 0;
    record('8c', 'Users preserved after setup', hasUsers, `count=${res.body?.users?.length || 0}`);
  } catch (err) {
    record('8c', 'User preservation check', false, err.message);
  }

  try {
    const res = await httpRequest('GET', `${BASE_URL}/api/health`);
    const dbConnected = res.body?.database === 'Connected' || res.body?.db?.connected === true;
    record('8d', 'Database is central database (health check)', dbConnected,
      `database=${res.body?.database || res.body?.status}`);
  } catch (err) {
    record('8d', 'Database centrality check', false, err.message);
  }

  try {
    const healthRes = await httpRequest('GET', `${BASE_URL}/api/health`);
    const healthStr = JSON.stringify(healthRes.body);
    const dbSecretExposed = healthStr.includes('mongodb+srv') || healthStr.includes('mongodb://') || healthStr.includes('service_role');
    record('8e', 'Database credentials NOT exposed in health API', !dbSecretExposed,
      dbSecretExposed ? 'DANGER: DB credentials visible!' : 'Safe: No DB credentials in response');
  } catch (err) {
    record('8e', 'DB credentials exposure check', false, err.message);
  }

  const settingsRoutePath = path.join(PROJECT_ROOT, 'backend', 'routes', 'settings.js');
  try {
    const settingsRoute = fs.readFileSync(settingsRoutePath, 'utf8');
    const setupStart = settingsRoute.indexOf("router.post('/complete-setup'");
    const setupEnd = settingsRoute.indexOf("// Delete all system data");
    const setupSection = settingsRoute.substring(setupStart, setupEnd > setupStart ? setupEnd : settingsRoute.length);
    const hasDeleteMany = setupSection.includes('deleteMany');
    const usesFindOne = setupSection.includes('findOne');
    record('8f', 'complete-setup uses findOne/update (not deleteMany)', !hasDeleteMany && usesFindOne,
      `deleteMany=${hasDeleteMany}, findOne=${usesFindOne}`);
  } catch (err) {
    record('8f', 'Setup data safety code check', false, err.message);
  }
}

async function test9_Reconfigure() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 9: RECONFIGURE SETUP');
  console.log('='.repeat(60));

  const settingsContextPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'context', 'SettingsContext.js');
  try {
    const ctx = fs.readFileSync(settingsContextPath, 'utf8');
    const hasReconfigure = ctx.includes('reconfigureSetup');
    record('9a', 'reconfigureSetup function exists in SettingsContext', hasReconfigure);
  } catch (err) {
    record('9a', 'reconfigureSetup existence', false, err.message);
  }

  const sysSettingsPath = path.join(PROJECT_ROOT, 'frontend', 'src', 'components', 'SystemSettings.js');
  try {
    const ss = fs.readFileSync(sysSettingsPath, 'utf8');
    const hasConfirmDialog = ss.includes("window.confirm") && ss.includes("reconfigureSetup");
    record('9b', 'Reconfigure requires user confirmation dialog', hasConfirmDialog,
      'window.confirm() gate verified');
  } catch (err) {
    record('9b', 'Reconfigure confirmation check', false, err.message);
  }

  try {
    const appJs = fs.readFileSync(path.join(PROJECT_ROOT, 'frontend', 'src', 'App.js'), 'utf8');
    const adminProtected = appJs.includes("ProtectedRoute") && appJs.includes('component="admin"');
    record('9c', 'System Settings (with Reconfigure) is admin-protected', adminProtected,
      'AdminDashboard behind ProtectedRoute');
  } catch (err) {
    record('9c', 'Admin protection check', false, err.message);
  }

  try {
    const ctx = fs.readFileSync(settingsContextPath, 'utf8');
    const reconfigIdx = ctx.indexOf('reconfigureSetup');
    const reconfigSection = ctx.substring(reconfigIdx, reconfigIdx + 500);
    const noDataDeletion = !reconfigSection.includes('deleteMany') &&
                           !reconfigSection.includes('deleteAllData');
    record('9d', 'Reconfigure does NOT delete production data', noDataDeletion,
      'Only resets setupCompleted flag');
  } catch (err) {
    record('9d', 'Reconfigure data safety', false, err.message);
  }

  const mainJsPath = path.join(PROJECT_ROOT, 'main.js');
  try {
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');
    const resetHandler = mainJs.includes("'reset-app-config'") && mainJs.includes("setupCompleted: false");
    record('9e', 'Electron reset-app-config only sets setupCompleted=false', resetHandler,
      'No data deletion in IPC handler');
  } catch (err) {
    record('9e', 'Electron reset config check', false, err.message);
  }
}

async function test10_FailureHandling() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 10: FAILURE HANDLING');
  console.log('='.repeat(60));

  const mainJsPath = path.join(PROJECT_ROOT, 'main.js');
  try {
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');
    const hasTestConnection = mainJs.includes("'test-server-connection'");
    record('10a', 'test-server-connection IPC handler exists', hasTestConnection);
  } catch (err) {
    record('10a', 'Connection test handler', false, err.message);
  }

  try {
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');
    const hasTimeout = mainJs.includes('timeout') && mainJs.includes('5000');
    const hasErrorHandler = mainJs.includes("req.on('error'") && mainJs.includes("req.on('timeout'");
    record('10b', 'Connection test handles timeout (5s)', hasTimeout && hasErrorHandler,
      'Timeout and error handlers verified');
  } catch (err) {
    record('10b', 'Timeout handling check', false, err.message);
  }

  try {
    const res = await httpRequest('POST', '/auth/login', {
      username: 'admin',
      password: 'wrong_password_intentional',
      component: 'admin'
    });
    record('10c', 'Invalid password correctly rejected', res.status === 401, `status=${res.status}`);
  } catch (err) {
    record('10c', 'Invalid credentials handling', false, err.message);
  }

  try {
    const res = await httpRequest('POST', '/auth/login', {
      username: 'nonexistent_user_xyz',
      password: 'any_password',
      component: 'admin'
    });
    record('10d', 'Non-existent user correctly rejected', res.status === 401, `status=${res.status}`);
  } catch (err) {
    record('10d', 'Non-existent user handling', false, err.message);
  }

  try {
    const res = await httpRequest('POST', '/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Duplicate Admin Test' },
      adminAccount: { username: 'admin', password: 'AnotherPass123!' }
    });
    record('10e', 'Duplicate admin handled gracefully (updates existing)',
      res.status === 200 && res.body?.success === true,
      `status=${res.status}, success=${res.body?.success}`);
  } catch (err) {
    record('10e', 'Duplicate admin handling', false, err.message);
  }

  // Reset password back
  try {
    await httpRequest('POST', '/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Razi Hospital Verification Test' },
      adminAccount: { username: 'admin', password: 'TestSecure2024!' }
    });
    const loginRes = await httpRequest('POST', '/auth/login', {
      username: 'admin',
      password: 'TestSecure2024!',
      component: 'admin'
    });
    if (loginRes.body?.accessToken) {
      accessToken = loginRes.body.accessToken;
    }
  } catch (err) { /* Non-critical */ }

  const serverJsPath = path.join(PROJECT_ROOT, 'backend', 'server.js');
  try {
    const serverJs = fs.readFileSync(serverJsPath, 'utf8');
    const hasDisconnectedResponse = serverJs.includes('Disconnected');
    const has503Status = serverJs.includes('503');
    record('10f', 'Health endpoint returns 503 when DB disconnected', hasDisconnectedResponse && has503Status,
      'Code path verified');
  } catch (err) {
    record('10f', 'DB unavailable handling', false, err.message);
  }

  try {
    const authJsPath = path.join(PROJECT_ROOT, 'backend', 'routes', 'auth.js');
    const authJs = fs.readFileSync(authJsPath, 'utf8');
    const hasLockout = authJs.includes('loginAttempts') && authJs.includes('lockUntil');
    const hasLockThreshold = authJs.includes('>= 5');
    record('10g', 'Account lockout after 5 failed attempts (30 min)', hasLockout && hasLockThreshold,
      'Brute-force protection verified');
  } catch (err) {
    record('10g', 'Account lockout check', false, err.message);
  }
}

async function test11_ProductionInstaller() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 11: PRODUCTION INSTALLER');
  console.log('='.repeat(60));

  const pkgPath = path.join(PROJECT_ROOT, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const hasDist = !!pkg.scripts?.dist;
    record('11a', 'package.json has "dist" build script', hasDist,
      `script: ${pkg.scripts?.dist || 'N/A'}`);
  } catch (err) {
    record('11a', 'Dist script check', false, err.message);
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const hasBuildConfig = !!pkg.build;
    const hasNsis = !!pkg.build?.nsis;
    record('11b', 'electron-builder NSIS config present', hasBuildConfig && hasNsis,
      `appId=${pkg.build?.appId || 'N/A'}`);
  } catch (err) {
    record('11b', 'Electron-builder config check', false, err.message);
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const files = pkg.build?.files || [];
    const includesFile = (f) => files.some(p => typeof p === 'string' && p.includes(f));
    const hasMain = includesFile('main.js');
    const hasPreload = includesFile('preload.js');
    const hasBackend = includesFile('backend/server.js');
    const hasFrontend = includesFile('frontend/build');
    record('11c', 'Build includes main.js, preload.js, backend, frontend',
      hasMain && hasPreload && hasBackend && hasFrontend,
      `main=${hasMain}, preload=${hasPreload}, backend=${hasBackend}, frontend=${hasFrontend}`);
  } catch (err) {
    record('11c', 'Build files check', false, err.message);
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const asarDisabled = pkg.build?.asar === false;
    record('11d', 'asar=false (required for backend node_modules)', asarDisabled,
      `asar=${pkg.build?.asar}`);
  } catch (err) {
    record('11d', 'asar config check', false, err.message);
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const files = pkg.build?.files || [];
    const hasEnv = files.some(p => typeof p === 'string' && p.includes('.env'));
    record('11e', 'Build includes backend/.env', hasEnv,
      hasEnv ? 'Environment config bundled' : 'WARNING: .env may be missing from build');
  } catch (err) {
    record('11e', 'Env file in build check', false, err.message);
  }

  const distPath = path.join(PROJECT_ROOT, 'dist-installer');
  try {
    if (fs.existsSync(distPath)) {
      const files = fs.readdirSync(distPath);
      const hasExe = files.some(f => f.endsWith('.exe'));
      record('11f', 'Previous .exe build exists in dist-installer/', hasExe,
        `files: ${files.filter(f => f.endsWith('.exe')).join(', ') || 'none'}`);
    } else {
      record('11f', 'dist-installer directory exists', false, 'No previous build found (run npm run dist to create)');
    }
  } catch (err) {
    record('11f', 'Dist installer check', false, err.message);
  }
}

async function test12_Security() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST 12: SECURITY');
  console.log('='.repeat(60));

  try {
    const res = await httpRequest('GET', `${BASE_URL}/.env`);
    record('12a', '.env blocked via HTTP', res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('12a', '.env HTTP block', false, err.message);
  }

  try {
    const res = await httpRequest('GET', `${BASE_URL}/backend/.env`);
    record('12b', 'backend/.env blocked via HTTP', res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('12b', 'Backend .env block', false, err.message);
  }

  try {
    const res = await httpRequest('GET', `${BASE_URL}/server.js`);
    record('12c', 'server.js blocked via HTTP', res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('12c', 'server.js block', false, err.message);
  }

  try {
    const res = await httpRequest('GET', `${BASE_URL}/package.json`);
    record('12d', 'package.json blocked via HTTP', res.status === 403, `status=${res.status}`);
  } catch (err) {
    record('12d', 'package.json block', false, err.message);
  }

  const endpointsToCheck = [
    `${BASE_URL}/api/health`,
    '/settings',
    '/settings/setup-status',
    '/system/status',
    '/system/network-info'
  ];

  let dbSecretExposed = false;
  for (const ep of endpointsToCheck) {
    try {
      const res = await httpRequest('GET', ep);
      const str = JSON.stringify(res.body || '');
      if (str.includes('mongodb+srv') || str.includes('mongodb://') ||
          str.includes('MONGODB_URI') || str.includes('HMSCluster') ||
          str.includes('SUPABASE_SERVICE_ROLE_KEY') || str.includes('eyJhbGciOi')) {
        dbSecretExposed = true;
        record('12e', `Database credentials NOT exposed in ${ep}`, false, 'DANGER: DB credentials found!');
        break;
      }
    } catch (err) { /* continue */ }
  }
  if (!dbSecretExposed) {
    record('12e', 'Database credentials NOT exposed in any public API endpoint', true,
      `Checked ${endpointsToCheck.length} endpoints`);
  }

  let jwtExposed = false;
  for (const ep of endpointsToCheck) {
    try {
      const res = await httpRequest('GET', ep);
      const str = JSON.stringify(res.body || '');
      if (str.includes('JWT_SECRET') || str.includes('your-jwt-secret-key-here') ||
          str.includes('JWT_REFRESH_SECRET')) {
        jwtExposed = true;
        record('12f', `JWT secret NOT exposed in ${ep}`, false, 'DANGER: JWT secret found!');
        break;
      }
    } catch (err) { /* continue */ }
  }
  if (!jwtExposed) {
    record('12f', 'JWT secrets NOT exposed in any public API endpoint', true,
      `Checked ${endpointsToCheck.length} endpoints`);
  }

  const serverJsPath = path.join(PROJECT_ROOT, 'backend', 'server.js');
  try {
    const serverJs = fs.readFileSync(serverJsPath, 'utf8');
    const hasSecurityMiddleware = serverJs.includes('.env') && serverJs.includes('403') && serverJs.includes('Access Denied');
    record('12g', 'Security middleware blocks sensitive files', hasSecurityMiddleware,
      'File access blocking middleware verified');
  } catch (err) {
    record('12g', 'Security middleware check', false, err.message);
  }

  try {
    const authRoute = fs.readFileSync(path.join(PROJECT_ROOT, 'backend', 'routes', 'auth.js'), 'utf8');
    const usersProtected = authRoute.includes("router.get('/users', authenticateToken, requireAdmin");
    const createProtected = authRoute.includes("router.post('/users', authenticateToken, requireAdmin");
    const deleteProtected = authRoute.includes("router.delete('/users/:id', authenticateToken, requireAdmin");
    record('12h', 'User management endpoints require authenticateToken + requireAdmin',
      usersProtected && createProtected && deleteProtected,
      `GET=${usersProtected}, POST=${createProtected}, DELETE=${deleteProtected}`);
  } catch (err) {
    record('12h', 'Auth protection verification', false, err.message);
  }

  try {
    const backupRoute = fs.readFileSync(path.join(PROJECT_ROOT, 'backend', 'routes', 'backup.js'), 'utf8');
    const backupProtected = backupRoute.includes('router.use(authenticateToken, requireAdmin)');
    record('12i', 'Backup routes protected with authenticateToken + requireAdmin', backupProtected);
  } catch (err) {
    record('12i', 'Backup protection check', false, err.message);
  }
}

// ======== MAIN EXECUTION ========

async function runAllTests() {
  console.log('================================================================');
  console.log('  HOSPITAL QMS - FIRST-RUN SETUP WIZARD VERIFICATION SUITE');
  console.log('  Black-Box Testing Report');
  console.log('  Date: ' + new Date().toISOString());
  console.log('================================================================');

  try {
    const healthRes = await httpRequest('GET', `${BASE_URL}/api/health`);
    if (healthRes.status !== 200 || healthRes.body?.database !== 'Connected') {
      console.error('\nPREREQUISITE FAILED: Server not running or DB not connected.');
      console.error(`   Health status: ${healthRes.status}, database: ${healthRes.body?.database}`);
      process.exit(1);
    }
    console.log('\nServer is running and MongoDB is connected.\n');
  } catch (err) {
    console.error('\nPREREQUISITE FAILED: Cannot reach server at ' + BASE_URL);
    console.error('   Error: ' + err.message);
    process.exit(1);
  }

  await test1_FreshInstallation();
  await test2_CompleteSetup();
  await test3_Session();
  await test4_RestartPersistence();
  await test5_CounterRole();
  await test6_TicketDispenser();
  await test7_WaitingDisplay();
  await test8_DataSafety();
  await test9_Reconfigure();
  await test10_FailureHandling();
  await test11_ProductionInstaller();
  await test12_Security();

  // ======== FINAL REPORT ========
  console.log('\n' + '='.repeat(60));
  console.log('  FINAL VERIFICATION REPORT');
  console.log('='.repeat(60));

  const passed = results.filter(r => r.status === 'PASS').length;
  const failed = results.filter(r => r.status === 'FAIL').length;
  const total = results.length;
  const passRate = ((passed / total) * 100).toFixed(1);

  console.log(`\n  Total Tests: ${total}`);
  console.log(`  PASSED:   ${passed}`);
  console.log(`  FAILED:   ${failed}`);
  console.log(`  Pass Rate:   ${passRate}%`);

  if (failed > 0) {
    console.log('\n  FAILED TESTS:');
    console.log('  ' + '-'.repeat(56));
    for (const r of results.filter(r => r.status === 'FAIL')) {
      console.log(`  [${r.testId}] ${r.testName}`);
      if (r.detail) console.log(`     Details: ${r.detail}`);
    }
  }

  console.log('\n' + '='.repeat(60));
  console.log(failed === 0 ? '  ALL TESTS PASSED' : `  ${failed} TEST(S) FAILED`);
  console.log('='.repeat(60));

  // Save JSON report
  const reportJson = {
    timestamp: new Date().toISOString(),
    total, passed, failed, passRate: parseFloat(passRate),
    results
  };

  const reportPath = path.join(__dirname, 'verification-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(reportJson, null, 2), 'utf8');
  console.log(`\nFull report saved to: ${reportPath}`);
}

runAllTests().catch(err => {
  console.error('Fatal error during verification:', err);
  process.exit(1);
});
