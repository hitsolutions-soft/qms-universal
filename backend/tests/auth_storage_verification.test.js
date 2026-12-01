const assert = require('assert');

// Mock browser storage (localStorage & sessionStorage)
class MockStorage {
  constructor() {
    this.store = {};
  }
  getItem(key) {
    return Object.prototype.hasOwnProperty.call(this.store, key) ? this.store[key] : null;
  }
  setItem(key, value) {
    this.store[key] = String(value);
  }
  removeItem(key) {
    delete this.store[key];
  }
  clear() {
    this.store = {};
  }
}

global.window = {};
global.sessionStorage = new MockStorage();
global.localStorage = new MockStorage();

async function runSuite() {
  console.log('🧪 Starting Auth Storage Verification Test Suite...\n');

  let testsPassed = 0;
  let testsFailed = 0;

  function runTest(name, fn) {
    try {
      global.sessionStorage.clear();
      global.localStorage.clear();
      fn();
      console.log(`  ✅ PASS: ${name}`);
      testsPassed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      testsFailed++;
    }
  }

  // Import authStorage module
  let authStorage;
  try {
    const fs = require('fs');
    const path = require('path');
    const code = fs.readFileSync(path.join(__dirname, '../../frontend/src/utils/authStorage.js'), 'utf8');
    
    // Convert ES exports to CommonJS for Node testing
    const cjsCode = code
      .replace(/export\s*\{[\s\S]*?\};/g, '')
      .replace(/export\s*default\s*authStorage;/g, '') +
      '\nmodule.exports = { ...authStorage, getStoredToken, getStoredRefreshToken, getStoredUser, getStoredComponent, saveStoredAuth, saveRefreshedTokens, clearStoredAuth, AUTH_STORAGE_KEYS, authStorage };';
    
    const m = { exports: {} };
    const wrapper = new Function('module', 'exports', 'window', 'sessionStorage', 'localStorage', cjsCode);
    wrapper(m, m.exports, global.window, global.sessionStorage, global.localStorage);
    authStorage = m.exports;
  } catch (err) {
    console.error('Failed to load authStorage:', err);
    process.exit(1);
  }

  const {
    getStoredToken,
    getStoredRefreshToken,
    getStoredUser,
    getStoredComponent,
    saveStoredAuth,
    saveRefreshedTokens,
    clearStoredAuth,
    AUTH_STORAGE_KEYS
  } = authStorage;

  // 1. TOKEN FALLBACK PRECEDENCE & SENTINEL VALUE HANDLING
  runTest('1. Token Precedence: sessionStorage.accessToken wins over all others', () => {
    sessionStorage.setItem('accessToken', 'sess_access_token');
    localStorage.setItem('accessToken', 'local_access_token');
    sessionStorage.setItem('token', 'sess_token');
    localStorage.setItem('token', 'local_token');
    sessionStorage.setItem('authToken', 'sess_auth_token');
    localStorage.setItem('authToken', 'local_auth_token');

    assert.strictEqual(getStoredToken(), 'sess_access_token');
  });

  runTest('1. Token Precedence: localStorage.accessToken wins if sessionStorage.accessToken is missing', () => {
    localStorage.setItem('accessToken', 'local_access_token');
    sessionStorage.setItem('token', 'sess_token');
    localStorage.setItem('token', 'local_token');

    assert.strictEqual(getStoredToken(), 'local_access_token');
  });

  runTest('1. Token Precedence: sessionStorage.token wins if accessToken keys are missing', () => {
    sessionStorage.setItem('token', 'sess_token');
    localStorage.setItem('token', 'local_token');
    sessionStorage.setItem('authToken', 'sess_auth_token');

    assert.strictEqual(getStoredToken(), 'sess_token');
  });

  runTest('1. Token Precedence: localStorage.token wins if prior keys missing', () => {
    localStorage.setItem('token', 'local_token');
    sessionStorage.setItem('authToken', 'sess_auth_token');

    assert.strictEqual(getStoredToken(), 'local_token');
  });

  runTest('1. Token Precedence: authToken keys used if others missing', () => {
    sessionStorage.setItem('authToken', 'sess_auth_token');
    assert.strictEqual(getStoredToken(), 'sess_auth_token');

    sessionStorage.clear();
    localStorage.setItem('authToken', 'local_auth_token');
    assert.strictEqual(getStoredToken(), 'local_auth_token');
  });

  runTest('1. Token Precedence: rejects sentinel strings "null", "undefined", and whitespace', () => {
    sessionStorage.setItem('accessToken', 'null');
    assert.strictEqual(getStoredToken(), null);

    sessionStorage.clear();
    sessionStorage.setItem('accessToken', 'undefined');
    assert.strictEqual(getStoredToken(), null);

    sessionStorage.clear();
    sessionStorage.setItem('accessToken', '   ');
    assert.strictEqual(getStoredToken(), null);
  });

  runTest('1. Token Precedence: empty string "" falls through to localStorage', () => {
    sessionStorage.setItem('accessToken', '');
    localStorage.setItem('accessToken', 'valid_local_token');
    assert.strictEqual(getStoredToken(), 'valid_local_token');
  });

  // 2. REFRESH TOKEN PRECEDENCE
  runTest('2. Refresh Token: sessionStorage takes precedence over localStorage', () => {
    sessionStorage.setItem('refreshToken', 'sess_refresh');
    localStorage.setItem('refreshToken', 'local_refresh');

    assert.strictEqual(getStoredRefreshToken(), 'sess_refresh');

    sessionStorage.removeItem('refreshToken');
    assert.strictEqual(getStoredRefreshToken(), 'local_refresh');
  });

  runTest('2. Refresh Token: rejects sentinel strings "null", "undefined", and empty strings', () => {
    sessionStorage.setItem('refreshToken', 'null');
    assert.strictEqual(getStoredRefreshToken(), null);

    sessionStorage.clear();
    sessionStorage.setItem('refreshToken', 'undefined');
    assert.strictEqual(getStoredRefreshToken(), null);

    sessionStorage.clear();
    sessionStorage.setItem('refreshToken', '   ');
    assert.strictEqual(getStoredRefreshToken(), null);
  });

  // 3. PARTIAL WRITES (TOKEN REFRESH VS FULL LOGIN)
  runTest('3. Partial Writes: saveRefreshedTokens preserves loginTime, user, and component untouched', () => {
    // Initial login state
    const originalUser = { id: 'u1', username: 'doctor1' };
    const originalLoginTime = '2026-09-13T08:00:00.000Z';
    sessionStorage.setItem('user', JSON.stringify(originalUser));
    localStorage.setItem('user', JSON.stringify(originalUser));
    sessionStorage.setItem('component', 'counter');
    localStorage.setItem('component', 'counter');
    sessionStorage.setItem('loginTime', originalLoginTime);
    localStorage.setItem('loginTime', originalLoginTime);
    sessionStorage.setItem('isAuthenticated', 'true');
    localStorage.setItem('isAuthenticated', 'true');

    // Perform partial write (silent refresh)
    saveRefreshedTokens('refreshed_access_token', 'refreshed_refresh_token');

    // Tokens updated in both storages
    assert.strictEqual(sessionStorage.getItem('accessToken'), 'refreshed_access_token');
    assert.strictEqual(localStorage.getItem('accessToken'), 'refreshed_access_token');
    assert.strictEqual(sessionStorage.getItem('token'), 'refreshed_access_token');
    assert.strictEqual(sessionStorage.getItem('authToken'), 'refreshed_access_token');
    assert.strictEqual(sessionStorage.getItem('refreshToken'), 'refreshed_refresh_token');
    assert.strictEqual(localStorage.getItem('refreshToken'), 'refreshed_refresh_token');

    // Unrelated fields strictly preserved
    assert.strictEqual(sessionStorage.getItem('loginTime'), originalLoginTime);
    assert.strictEqual(localStorage.getItem('loginTime'), originalLoginTime);
    assert.deepStrictEqual(JSON.parse(sessionStorage.getItem('user')), originalUser);
    assert.strictEqual(sessionStorage.getItem('component'), 'counter');
    assert.strictEqual(sessionStorage.getItem('isAuthenticated'), 'true');
  });

  // 4. OMITTED VS EXPLICITLY NULL ARGUMENTS
  runTest('4. Omitted arguments: saveStoredAuth without user/component preserves existing user/component', () => {
    const existingUser = { id: 'u2', username: 'nurse2' };
    sessionStorage.setItem('user', JSON.stringify(existingUser));
    localStorage.setItem('user', JSON.stringify(existingUser));
    sessionStorage.setItem('component', 'reception');
    localStorage.setItem('component', 'reception');

    // Call with omitted / null user and component
    saveStoredAuth('token_xyz', 'refresh_xyz');

    assert.deepStrictEqual(JSON.parse(sessionStorage.getItem('user')), existingUser);
    assert.deepStrictEqual(JSON.parse(localStorage.getItem('user')), existingUser);
    assert.strictEqual(sessionStorage.getItem('component'), 'reception');
    assert.strictEqual(localStorage.getItem('component'), 'reception');
  });

  // 5. USER PROFILE & MALFORMED SESSION JSON
  runTest('5. User Profile: parses valid user JSON from session or local storage', () => {
    const userObj = { id: 'u200', username: 'nurse_mary', permissions: { canServe: true } };
    localStorage.setItem('user', JSON.stringify(userObj));

    const retrieved = getStoredUser();
    assert.deepStrictEqual(retrieved, userObj);
  });

  runTest('5. User Profile: malformed session user JSON returns null (preserving original baseline behavior)', () => {
    // In original authService.getCurrentUser:
    // const user = sessionStorage.getItem('user') || localStorage.getItem('user');
    // If sessionStorage has invalid JSON, JSON.parse throws and returns null.
    sessionStorage.setItem('user', '{broken_json_session');
    localStorage.setItem('user', JSON.stringify({ id: 'valid_local' }));

    assert.strictEqual(getStoredUser(), null);
  });

  // 6. COMPONENT SCOPE
  runTest('6. Component Scope: resolves stored component name', () => {
    sessionStorage.setItem('component', 'dispenser');
    assert.strictEqual(getStoredComponent(), 'dispenser');

    sessionStorage.clear();
    localStorage.setItem('component', 'admin');
    assert.strictEqual(getStoredComponent(), 'admin');

    localStorage.clear();
    assert.strictEqual(getStoredComponent(), null);
  });

  // 7. LOGOUT CLEANUP OF EXACT AUTH KEYS
  runTest('7. Logout: clearStoredAuth removes all 8 keys from both storage targets', () => {
    saveStoredAuth('tok', 'ref', { id: 'u' }, 'admin');

    clearStoredAuth();

    for (const key of AUTH_STORAGE_KEYS) {
      assert.strictEqual(sessionStorage.getItem(key), null, `sessionStorage still has: ${key}`);
      assert.strictEqual(localStorage.getItem(key), null, `localStorage still has: ${key}`);
    }

    assert.strictEqual(getStoredToken(), null);
    assert.strictEqual(getStoredRefreshToken(), null);
    assert.strictEqual(getStoredUser(), null);
    assert.strictEqual(getStoredComponent(), null);
  });

  console.log('\n====================================================');
  console.log(`TEST SUMMARY: ${testsPassed} passed, ${testsFailed} failed`);
  console.log('====================================================\n');

  if (testsFailed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Unhandled error in test suite:', err);
  process.exit(1);
});
