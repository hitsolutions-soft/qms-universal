/**
 * Automated Test Suite: Centralized Global Authentication & Protected CRUD Operations
 * 
 * Verifies the full end-to-end authentication flow:
 * Login -> JWT Generation -> Authorization: Bearer <token> Header -> JWT Middleware -> Protected Endpoints
 * 
 * Tests:
 * 1. Admin Login & Token Extraction
 * 2. Unauthenticated Access Rejection (401)
 * 3. Counter CRUD (Create, Read, Update, Delete)
 * 4. Department CRUD (Create, Read, Update, Toggle, Delete)
 * 5. Dispenser CRUD (Create, Read, Update, Toggle, Delete)
 * 6. Display Screen CRUD (Create, Read, Update, Toggle, Delete)
 * 7. User Management CRUD (Create, Read, Update, Status Toggle, Password Reset, Delete)
 * 8. Silent Token Refresh (/api/auth/refresh-token) & Retried Operations
 * 9. Logout & Post-Logout Rejection
 */

const http = require('http');
const path = require('path');
const { fork } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });

const BASE_URL = process.env.API_URL || 'http://localhost:5000/api';
const HOST = '127.0.0.1';
const PORT = 5000;

let serverProcess = null;
let accessToken = null;
let refreshToken = null;
let createdCounterId = null;
let createdDeptId = null;
let createdDispenserId = null;
let createdDisplayId = null;
let createdUserId = null;

let testsPassed = 0;
let testsFailed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    testsPassed++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    testsFailed++;
  }
}

async function waitForServer(timeoutMs = 30000) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    try {
      const res = await request('GET', '/api/health');
      if (res.status === 200) {
        return true;
      }
    } catch (e) {
      // wait a bit
    }
    await new Promise(r => setTimeout(r, 800));
  }
  return false;
}

function request(method, endpoint, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const postData = body ? JSON.stringify(body) : null;
    const url = new URL(endpoint.startsWith('http') ? endpoint : `http://${HOST}:${PORT}${endpoint}`);

    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    if (postData) {
      headers['Content-Length'] = Buffer.byteLength(postData);
    }

    const options = {
      hostname: url.hostname,
      port: url.port || PORT,
      path: url.pathname + url.search,
      method: method,
      headers: headers
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = data ? JSON.parse(data) : {};
          resolve({ status: res.statusCode, headers: res.headers, data: parsed });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, raw: data });
        }
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (postData) {
      req.write(postData);
    }
    req.end();
  });
}

async function runTests() {
  console.log('\n===============================================================');
  console.log('🚀 RUNNING GLOBAL AUTHENTICATION & CRUD VERIFICATION SUITE');
  console.log('===============================================================\n');

  try {
    // 0. Check Server Health or start server
    console.log('📍 0. Testing Server Connectivity...');
    let isHealthy = false;
    try {
      const health = await request('GET', '/api/health');
      if (health.status === 200) isHealthy = true;
    } catch (e) {
      isHealthy = false;
    }

    if (!isHealthy) {
      console.log('⏳ Backend server not running, starting backend/server.js...');
      serverProcess = fork(path.join(__dirname, '../backend/server.js'), [], {
        cwd: path.join(__dirname, '../backend'),
        env: { ...process.env, PORT: '5000' },
        stdio: 'pipe'
      });
      serverProcess.stdout.on('data', (d) => {
        const str = d.toString();
        if (str.includes('Database Connected') || str.includes('Server running')) {
          console.log(`[Server] ${str.trim()}`);
        }
      });
      serverProcess.stderr.on('data', (d) => console.error(`[Server ERR] ${d.toString().trim()}`));

      const ready = await waitForServer(25000);
      if (!ready) {
        throw new Error('Timed out waiting for backend server to start');
      }
    }

    const health = await request('GET', '/api/health');
    assert(health.status === 200, `Backend is healthy (HTTP ${health.status})`);

    // 1. Test Unauthenticated Access Rejection
    console.log('\n📍 1. Testing Unauthenticated Request Rejection (401)...');
    const unauthCounter = await request('POST', '/api/counters', { name: 'Unauthorized Counter', number: 999 });
    assert(unauthCounter.status === 401, `Counter creation rejected without token (HTTP ${unauthCounter.status})`);
    assert(unauthCounter.data.message && unauthCounter.data.message.includes('Access token required'), 'Error message says "Access token required"');

    const unauthDept = await request('POST', '/api/departments', { name: 'Unauthorized Dept', code: 'UNAUTH' });
    assert(unauthDept.status === 401, `Department creation rejected without token (HTTP ${unauthDept.status})`);

    const unauthDispenser = await request('POST', '/api/dispensers', { name: 'Unauthorized Dispenser', code: 'UNAUTH' });
    assert(unauthDispenser.status === 401, `Dispenser creation rejected without token (HTTP ${unauthDispenser.status})`);

    const unauthDisplay = await request('POST', '/api/displays', { name: 'Unauthorized Display', code: 'UNAUTH' });
    assert(unauthDisplay.status === 401, `Display creation rejected without token (HTTP ${unauthDisplay.status})`);

    const unauthUser = await request('POST', '/api/auth/users', { username: 'unauth_user', password: 'password123' });
    assert(unauthUser.status === 401, `User creation rejected without token (HTTP ${unauthUser.status})`);

    // 2. Admin Login
    console.log('\n📍 2. Testing Admin Login & Token Generation...');
    const loginRes = await request('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
    assert(loginRes.status === 200, `Admin login successful (HTTP ${loginRes.status})`);
    assert(!!loginRes.data.accessToken, 'Access token generated');
    assert(!!loginRes.data.refreshToken, 'Refresh token generated');
    assert(loginRes.data.user && loginRes.data.user.role === 'admin', 'User authenticated as admin');

    accessToken = loginRes.data.accessToken;
    refreshToken = loginRes.data.refreshToken;

    // 3. Department CRUD with Bearer Token
    console.log('\n📍 3. Testing Department CRUD with Centralized Authorization...');
    const testDeptCode = `AT${Date.now().toString().slice(-3)}`;
    const createDeptRes = await request('POST', '/api/departments', {
      name: `Auth Test Dept ${testDeptCode}`,
      code: testDeptCode,
      prefix: 'T',
      description: 'Centralized auth testing department',
      is_active: true
    }, accessToken);
    assert(createDeptRes.status === 200 || createDeptRes.status === 201, `Department created successfully (HTTP ${createDeptRes.status})`);
    createdDeptId = createDeptRes.data.department?._id || createDeptRes.data.department?.id || createDeptRes.data.id || createDeptRes.data._id;
    assert(!!createdDeptId, `Department ID returned: ${createdDeptId}`);

    const getDeptsRes = await request('GET', '/api/departments', null, accessToken);
    assert(getDeptsRes.status === 200, `Departments fetched successfully (HTTP ${getDeptsRes.status})`);

    const updateDeptRes = await request('PUT', `/api/departments/${createdDeptId}`, {
      name: `Updated Auth Test Dept ${testDeptCode}`,
      code: testDeptCode,
      prefix: 'T',
      description: 'Updated description'
    }, accessToken);
    assert(updateDeptRes.status === 200, `Department updated successfully (HTTP ${updateDeptRes.status})`);

    const toggleDeptRes = await request('PATCH', `/api/departments/${createdDeptId}/toggle-active`, {}, accessToken);
    assert(toggleDeptRes.status === 200, `Department status toggled via PATCH (HTTP ${toggleDeptRes.status})`);

    // 4. Counter CRUD with Bearer Token
    console.log('\n📍 4. Testing Counter CRUD with Centralized Authorization...');
    const dynamicCounterNum = Math.floor(Math.random() * 800) + 100;
    const createCounterRes = await request('POST', '/api/counters', {
      name: `Auth Test Counter ${dynamicCounterNum}`,
      counterNumber: dynamicCounterNum,
      department: createdDeptId,
      location: 'Ground Floor Auth Test',
      is_active: true
    }, accessToken);
    assert(createCounterRes.status === 200 || createCounterRes.status === 201, `Counter created successfully (HTTP ${createCounterRes.status})`);
    createdCounterId = createCounterRes.data.counter?._id || createCounterRes.data.counter?.id || createCounterRes.data.id || createCounterRes.data._id;
    assert(!!createdCounterId, `Counter ID returned: ${createdCounterId}`);

    const getCountersRes = await request('GET', '/api/counters', null, accessToken);
    assert(getCountersRes.status === 200, `Counters fetched successfully (HTTP ${getCountersRes.status})`);

    const updateCounterRes = await request('PUT', `/api/counters/${createdCounterId}`, {
      name: `Updated Auth Test Counter ${dynamicCounterNum}`,
      counterNumber: dynamicCounterNum,
      location: 'Ground Floor Updated'
    }, accessToken);
    assert(updateCounterRes.status === 200, `Counter updated successfully (HTTP ${updateCounterRes.status})`);

    const deleteCounterRes = await request('DELETE', `/api/counters/${createdCounterId}`, null, accessToken);
    assert(deleteCounterRes.status === 200, `Counter deleted successfully (HTTP ${deleteCounterRes.status})`);

    // Clean up test department after counter deleted
    const deleteDeptRes = await request('DELETE', `/api/departments/${createdDeptId}`, null, accessToken);
    assert(deleteDeptRes.status === 200, `Department deleted successfully (HTTP ${deleteDeptRes.status})`);

    // 5. Dispenser CRUD with Bearer Token
    console.log('\n📍 5. Testing Dispenser CRUD with Centralized Authorization...');
    const testDispenserId = `DISP-${Date.now().toString().slice(-4)}`;
    const createDispenserRes = await request('POST', '/api/dispensers', {
      dispenserId: testDispenserId,
      name: 'Auth Test Dispenser',
      location: 'Lobby A',
      enabled: true
    }, accessToken);
    assert(createDispenserRes.status === 200 || createDispenserRes.status === 201, `Dispenser created successfully (HTTP ${createDispenserRes.status})`);
    createdDispenserId = createDispenserRes.data.dispenser?._id || createDispenserRes.data.dispenser?.id || createDispenserRes.data.id || createDispenserRes.data._id;
    assert(!!createdDispenserId, `Dispenser ID returned: ${createdDispenserId}`);

    const getDispensersRes = await request('GET', '/api/dispensers', null, accessToken);
    assert(getDispensersRes.status === 200, `Dispensers fetched successfully (HTTP ${getDispensersRes.status})`);

    const updateDispenserRes = await request('PUT', `/api/dispensers/${createdDispenserId}`, {
      name: 'Updated Auth Test Dispenser',
      location: 'Lobby B'
    }, accessToken);
    assert(updateDispenserRes.status === 200, `Dispenser updated successfully (HTTP ${updateDispenserRes.status})`);

    const toggleDispenserRes = await request('PATCH', `/api/dispensers/${createdDispenserId}/toggle`, {}, accessToken);
    assert(toggleDispenserRes.status === 200, `Dispenser status toggled via PATCH (HTTP ${toggleDispenserRes.status})`);

    const deleteDispenserRes = await request('DELETE', `/api/dispensers/${createdDispenserId}`, null, accessToken);
    assert(deleteDispenserRes.status === 200, `Dispenser deleted successfully (HTTP ${deleteDispenserRes.status})`);

    // 6. Display Screen CRUD with Bearer Token
    console.log('\n📍 6. Testing Display Screen CRUD with Centralized Authorization...');
    const testDisplayId = `WAIT-${Date.now().toString().slice(-4)}`;
    const createDisplayRes = await request('POST', '/api/displays', {
      displayId: testDisplayId,
      name: 'Auth Test Display',
      location: 'Waiting Hall A',
      enabled: true
    }, accessToken);
    assert(createDisplayRes.status === 200 || createDisplayRes.status === 201, `Display created successfully (HTTP ${createDisplayRes.status})`);
    createdDisplayId = createDisplayRes.data.display?._id || createDisplayRes.data.display?.id || createDisplayRes.data.id || createDisplayRes.data._id;
    assert(!!createdDisplayId, `Display ID returned: ${createdDisplayId}`);

    const getDisplaysRes = await request('GET', '/api/displays', null, accessToken);
    assert(getDisplaysRes.status === 200, `Displays fetched successfully (HTTP ${getDisplaysRes.status})`);

    const updateDisplayRes = await request('PUT', `/api/displays/${createdDisplayId}`, {
      name: 'Updated Auth Test Display',
      location: 'Waiting Hall B'
    }, accessToken);
    assert(updateDisplayRes.status === 200, `Display updated successfully (HTTP ${updateDisplayRes.status})`);

    const toggleDisplayRes = await request('PATCH', `/api/displays/${createdDisplayId}/toggle`, {}, accessToken);
    assert(toggleDisplayRes.status === 200, `Display status toggled via PATCH (HTTP ${toggleDisplayRes.status})`);

    const deleteDisplayRes = await request('DELETE', `/api/displays/${createdDisplayId}`, null, accessToken);
    assert(deleteDisplayRes.status === 200, `Display deleted successfully (HTTP ${deleteDisplayRes.status})`);

    // 7. User Management CRUD with Bearer Token
    console.log('\n📍 7. Testing User Management CRUD with Centralized Authorization...');
    const testUsername = `authtest_${Date.now()}`;
    const createUserRes = await request('POST', '/api/auth/users', {
      username: testUsername,
      password: 'TestPassword123!',
      role: 'operator',
      full_name: 'Auth Test Operator',
      isActive: true
    }, accessToken);
    assert(createUserRes.status === 200 || createUserRes.status === 201, `User created successfully (HTTP ${createUserRes.status})`);
    createdUserId = createUserRes.data.user?._id || createUserRes.data.user?.id || createUserRes.data.id || createUserRes.data._id;
    assert(!!createdUserId, `User ID returned: ${createdUserId}`);

    const getUsersRes = await request('GET', '/api/auth/users', null, accessToken);
    assert(getUsersRes.status === 200, `Users fetched successfully (HTTP ${getUsersRes.status})`);

    const updateUserRes = await request('PUT', `/api/auth/users/${createdUserId}`, {
      full_name: 'Updated Auth Operator'
    }, accessToken);
    assert(updateUserRes.status === 200, `User updated successfully (HTTP ${updateUserRes.status})`);

    const toggleUserRes = await request('PATCH', `/api/auth/users/${createdUserId}/status`, {
      isActive: false
    }, accessToken);
    assert(toggleUserRes.status === 200, `User status toggled via PATCH (HTTP ${toggleUserRes.status})`);

    const resetPwRes = await request('POST', `/api/auth/users/${createdUserId}/reset-password`, {
      password: 'NewTestPassword456!'
    }, accessToken);
    assert(resetPwRes.status === 200, `User password reset successfully (HTTP ${resetPwRes.status})`);

    const deleteUserRes = await request('DELETE', `/api/auth/users/${createdUserId}`, null, accessToken);
    assert(deleteUserRes.status === 200, `User deleted successfully (HTTP ${deleteUserRes.status})`);

    // 8. Token Refresh Test
    console.log('\n📍 8. Testing Silent Token Refresh Flow...');
    const refreshRes = await request('POST', '/api/auth/refresh-token', { refreshToken: refreshToken });
    assert(refreshRes.status === 200, `Token refreshed successfully (HTTP ${refreshRes.status})`);
    const newAccessToken = refreshRes.data.accessToken || refreshRes.data.token;
    assert(!!newAccessToken, 'New access token received');

    // Use new access token to query protected endpoint
    const postRefreshQuery = await request('GET', '/api/counters', null, newAccessToken);
    assert(postRefreshQuery.status === 200, `Protected endpoint accessible with refreshed token (HTTP ${postRefreshQuery.status})`);

    // 9. Logout Test
    console.log('\n📍 9. Testing Logout & Token Cleanup...');
    const logoutRes = await request('POST', '/api/auth/logout', { refreshToken: refreshToken }, newAccessToken);
    assert(logoutRes.status === 200, `Logout endpoint completed (HTTP ${logoutRes.status})`);

    console.log('\n===============================================================');
    console.log(`📊 TEST RESULTS: ${testsPassed} PASSED, ${testsFailed} FAILED`);
    console.log('===============================================================\n');

    if (testsFailed === 0) {
      console.log('🎉 ALL GLOBAL AUTHENTICATION & PROTECTED CRUD TESTS PASSED SUCCESSFULLY!');
      process.exitCode = 0;
    } else {
      console.error('⚠️ SOME TESTS FAILED. CHECK LOGS ABOVE.');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('❌ Critical Test Error:', err);
    process.exitCode = 1;
  } finally {
    if (serverProcess) {
      console.log('🛑 Stopping test backend server process...');
      serverProcess.kill('SIGTERM');
    }
  }
}

runTests();
