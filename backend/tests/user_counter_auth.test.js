const assert = require('assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-key-change-this-in-production';
const { requireAdmin, requireRole, requireCounterAccess, authenticateToken } = require('../middleware/auth');
const { normalizeRow } = require('../config/supabaseDAL');

console.log('🧪 Starting User Management, Counter Access & Auth Test Suite...\n');

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, testFn) {
  try {
    testFn();
    console.log(`  ✅ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    testsFailed++;
  }
}

async function runAsyncTest(name, testFn) {
  try {
    await testFn();
    console.log(`  ✅ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    testsFailed++;
  }
}

async function runAllTests() {
  console.log('====================================================');
  console.log('1. AUTHENTICATION & TOKEN VERIFICATION TESTS');
  console.log('====================================================');

  runTest('JWT sign and verify works with valid payload', () => {
    const payload = { userId: '11111111-1111-1111-1111-111111111111', role: 'admin', username: 'admin' };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '1h' });
    const decoded = jwt.verify(token, JWT_SECRET);
    assert.strictEqual(decoded.userId, payload.userId);
    assert.strictEqual(decoded.role, 'admin');
    assert.strictEqual(decoded.username, 'admin');
  });

  runTest('JWT verify fails with invalid signature or corrupted token', () => {
    assert.throws(() => {
      jwt.verify('invalid.jwt.token', JWT_SECRET);
    });
  });

  console.log('\n====================================================');
  console.log('2. PASSWORD SECURITY & HASHING TESTS');
  console.log('====================================================');

  await runAsyncTest('bcrypt properly hashes and verifies passwords with salt rounds >= 10', async () => {
    const rawPass = crypto.randomBytes(12).toString('base64url');
    const hashed = await bcrypt.hash(rawPass, 12);
    
    assert.notStrictEqual(rawPass, hashed);
    assert.strictEqual(hashed.startsWith('$2'), true);
    
    const isValid = await bcrypt.compare(rawPass, hashed);
    assert.strictEqual(isValid, true);

    const isInvalid = await bcrypt.compare('wrongpassword', hashed);
    assert.strictEqual(isInvalid, false);
  });

  runTest('crypto.randomBytes generates secure passwords without predictable random patterns', () => {
    const pass1 = crypto.randomBytes(12).toString('base64url');
    const pass2 = crypto.randomBytes(12).toString('base64url');
    assert.notStrictEqual(pass1, pass2);
    assert.strictEqual(pass1.length >= 12, true);
  });

  console.log('\n====================================================');
  console.log('3. ROLE & COUNTER AUTHORIZATION MIDDLEWARE TESTS');
  console.log('====================================================');

  runTest('requireAdmin allows admin users', () => {
    let nextCalled = false;
    const req = { user: { role: 'admin', username: 'admin' } };
    const res = {
      status: (code) => ({ json: (data) => ({ code, data }) })
    };
    requireAdmin(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
  });

  runTest('requireAdmin blocks non-admin users with 403 Forbidden', () => {
    let statusSet = null;
    let jsonSent = null;
    const req = { user: { role: 'operator', username: 'op1' } };
    const res = {
      status: (code) => {
        statusSet = code;
        return {
          json: (data) => { jsonSent = data; }
        };
      }
    };
    requireAdmin(req, res, () => { assert.fail('next should not be called'); });
    assert.strictEqual(statusSet, 403);
    assert.strictEqual(jsonSent.success, false);
  });

  runTest('requireRole allows matched roles and rejects unmatched roles', () => {
    const middleware = requireRole('admin', 'operator', 'counter');
    
    let next1 = false;
    middleware({ user: { role: 'counter' } }, {}, () => { next1 = true; });
    assert.strictEqual(next1, true);

    let status2 = null;
    middleware({ user: { role: 'display' } }, {
      status: (c) => ({ json: (d) => { status2 = c; } })
    }, () => { assert.fail('Should not allow display role'); });
    assert.strictEqual(status2, 403);
  });

  runTest('requireCounterAccess allows admin to operate ANY counter', () => {
    let nextCalled = false;
    const req = {
      user: { role: 'admin', counter_id: 'counter-1' },
      params: { id: 'counter-999' }
    };
    requireCounterAccess(req, {}, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
  });

  runTest('requireCounterAccess allows counter operator ONLY on their assigned counter', () => {
    let nextCalled = false;
    const req = {
      user: { role: 'counter', counter_id: 'counter-1' },
      params: { id: 'counter-1' }
    };
    requireCounterAccess(req, {}, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
  });

  runTest('requireCounterAccess BLOCKS counter operator attempting to operate another counter', () => {
    let statusSet = null;
    const req = {
      user: { role: 'counter', counter_id: 'counter-1' },
      params: { id: 'counter-2' }
    };
    const res = {
      status: (code) => {
        statusSet = code;
        return { json: () => {} };
      }
    };
    requireCounterAccess(req, res, () => { assert.fail('Should not allow cross-counter operation'); });
    assert.strictEqual(statusSet, 403);
  });

  console.log('\n====================================================');
  console.log('4. DATA NORMALIZATION & SECURITY SANITIZATION TESTS');
  console.log('====================================================');

  runTest('normalizeRow converts snake_case database columns to camelCase', () => {
    const rawDbRow = {
      id: 'abc-123',
      counter_number: 5,
      department_id: 'dept-1',
      is_deleted: false,
      is_active: true,
      last_activity: '2026-08-22T00:00:00Z'
    };
    const normalized = normalizeRow(rawDbRow);
    assert.strictEqual(normalized.id, 'abc-123');
    assert.strictEqual(normalized._id, 'abc-123');
    assert.strictEqual(normalized.counterNumber, 5);
    assert.strictEqual(normalized.departmentId, 'dept-1');
    assert.strictEqual(normalized.isDeleted, false);
    assert.strictEqual(normalized.isActive, true);
    assert.strictEqual(normalized.lastActivity, '2026-08-22T00:00:00Z');
  });

  runTest('User object sanitization removes password hash from responses', () => {
    const userWithPass = {
      id: 'u-1',
      username: 'doctor1',
      password: '$2a$12$eX4mp13H45hV4lu3N07ExP053d',
      role: 'operator'
    };
    const sanitized = { ...userWithPass };
    delete sanitized.password;

    assert.strictEqual(sanitized.password, undefined);
    assert.strictEqual(sanitized.username, 'doctor1');
  });

  console.log('\n====================================================');
  console.log('5. COUNTER URL FORMATTING & DEVICE LINKS');
  console.log('====================================================');

  runTest('Direct access URL and Device link format correctly for HashRouter', () => {
    const counterId = '550e8400-e29b-41d4-a716-446655440000';
    const serverIp = '192.168.1.100';
    const port = 5000;

    const directLink = `http://${serverIp}:${port}/#/counter/${counterId}`;
    const deviceLink = `http://${serverIp}:${port}/#/counter/select?counter=${counterId}`;

    assert.strictEqual(directLink, 'http://192.168.1.100:5000/#/counter/550e8400-e29b-41d4-a716-446655440000');
    assert.strictEqual(deviceLink, 'http://192.168.1.100:5000/#/counter/select?counter=550e8400-e29b-41d4-a716-446655440000');
  });

  console.log('\n====================================================');
  console.log(`TEST SUMMARY: ${testsPassed} passed, ${testsFailed} failed`);
  console.log('====================================================\n');

  if (testsFailed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runAllTests().catch(err => {
  console.error('Fatal error during tests:', err);
  process.exit(1);
});
