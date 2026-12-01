/**
 * Isolated Unit Test Suite: User Management Password Policy & Payload Construction
 * 
 * Verifies:
 * 1. Edit User: Password omitted ONLY when genuinely empty ('', null, undefined).
 * 2. Edit User: Nonempty value failing policy (< 4 chars) raises error, never silently discarded or trimmed.
 * 3. Add User: Empty password rejected with 'Password is required'.
 * 4. Add User: Nonempty short password rejected with 'Password must be at least 4 characters long'.
 * 5. Reset Password: Empty rejected with 'Password is required', short rejected with policy error.
 * 6. Password characters are NEVER trimmed across any operation.
 * 7. Isolated execution: Zero network requests, zero database updates.
 */

const assert = require('assert');
const path = require('path');
const {
  PASSWORD_POLICY,
  isGenuinelyEmpty,
  validatePasswordPolicy,
  validateUserForm,
  buildCreateUserPayload,
  buildUpdateUserPayload,
  validateResetPassword,
  buildResetPasswordPayload
} = require('../frontend/src/utils/userValidation');

console.log('🧪 Starting Isolated User Payload Construction Test Suite...\n');

let passCount = 0;
let totalCount = 0;

function test(name, fn) {
  totalCount++;
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passCount++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    throw err;
  }
}

// ----------------------------------------------------------------------------
// Group 1: isGenuinelyEmpty & validatePasswordPolicy
// ----------------------------------------------------------------------------
console.log('--- Group 1: Password Policy & Genuine Empty Checks ---');

test('isGenuinelyEmpty detects empty string, null, and undefined', () => {
  assert.strictEqual(isGenuinelyEmpty(''), true);
  assert.strictEqual(isGenuinelyEmpty(null), true);
  assert.strictEqual(isGenuinelyEmpty(undefined), true);
  assert.strictEqual(isGenuinelyEmpty('   '), false);
  assert.strictEqual(isGenuinelyEmpty('a'), false);
});

test('validatePasswordPolicy allows empty string when optional (Edit User)', () => {
  const result = validatePasswordPolicy('', false);
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.error, null);
  assert.strictEqual(result.isEmpty, true);
});

test('validatePasswordPolicy rejects empty string when required (Add User / Reset Password)', () => {
  const result = validatePasswordPolicy('', true);
  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.error, PASSWORD_POLICY.requiredMessage);
  assert.strictEqual(result.isEmpty, true);
});

test('validatePasswordPolicy rejects short password (length 3)', () => {
  const result = validatePasswordPolicy('abc', false);
  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.error, PASSWORD_POLICY.errorMessage);
  assert.strictEqual(result.isEmpty, false);
});

test('validatePasswordPolicy rejects 3 spaces (nonempty, length 3, fails policy)', () => {
  const result = validatePasswordPolicy('   ', false);
  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.error, PASSWORD_POLICY.errorMessage);
  assert.strictEqual(result.isEmpty, false);
});

test('validatePasswordPolicy accepts valid password of 4 characters', () => {
  const result = validatePasswordPolicy('1234', true);
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.error, null);
  assert.strictEqual(result.isEmpty, false);
});

test('validatePasswordPolicy accepts password with spaces that meets min length', () => {
  const result = validatePasswordPolicy(' a b ', false);
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.error, null);
  assert.strictEqual(result.isEmpty, false);
});

// ----------------------------------------------------------------------------
// Group 2: Edit User Payload Construction
// ----------------------------------------------------------------------------
console.log('\n--- Group 2: Edit User Payload Construction ---');

test('Edit User omits password property when field is empty string', () => {
  const formData = {
    username: 'john_operator',
    password: '',
    role: 'operator',
    counterId: null,
    departmentId: 'dept-1',
    permissions: { canCallTokens: true }
  };

  const payload = buildUpdateUserPayload(formData);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payload, 'password'), false);
  assert.strictEqual(payload.username, 'john_operator');
  assert.strictEqual(payload.role, 'operator');
  assert.strictEqual(payload.departmentId, 'dept-1');
});

test('Edit User omits password property when field is null or undefined', () => {
  const payloadNull = buildUpdateUserPayload({ username: 'op_null', password: null, role: 'operator' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payloadNull, 'password'), false);

  const payloadUndef = buildUpdateUserPayload({ username: 'op_undef', password: undefined, role: 'operator' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payloadUndef, 'password'), false);
});

test('Edit User rejects nonempty short password without silently discarding it', () => {
  const formData = {
    username: 'john_operator',
    password: '123',
    role: 'operator'
  };

  assert.throws(() => {
    buildUpdateUserPayload(formData);
  }, (err) => {
    return err.message === PASSWORD_POLICY.errorMessage &&
           err.validationErrors?.password === PASSWORD_POLICY.errorMessage;
  });
});

test('Edit User rejects 3 spaces (nonempty) and does not silently omit it', () => {
  const formData = {
    username: 'john_operator',
    password: '   ',
    role: 'operator'
  };

  assert.throws(() => {
    buildUpdateUserPayload(formData);
  }, (err) => {
    return err.message === PASSWORD_POLICY.errorMessage &&
           err.validationErrors?.password === PASSWORD_POLICY.errorMessage;
  });
});

test('Edit User includes password when valid and preserves password characters without trimming', () => {
  const untrimmedPassword = '  Secret Pass 123!  ';
  const formData = {
    username: 'john_operator',
    password: untrimmedPassword,
    role: 'operator'
  };

  const payload = buildUpdateUserPayload(formData);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payload, 'password'), true);
  assert.strictEqual(payload.password, untrimmedPassword);
  assert.strictEqual(payload.password.length, untrimmedPassword.length);
});

// ----------------------------------------------------------------------------
// Group 3: Add User Payload Construction
// ----------------------------------------------------------------------------
console.log('\n--- Group 3: Add User Payload Construction ---');

test('Add User rejects genuinely empty password', () => {
  const formData = {
    username: 'new_staff',
    password: '',
    role: 'operator'
  };

  assert.throws(() => {
    buildCreateUserPayload(formData);
  }, (err) => {
    return err.message === PASSWORD_POLICY.requiredMessage &&
           err.validationErrors?.password === PASSWORD_POLICY.requiredMessage;
  });
});

test('Add User rejects nonempty short password', () => {
  const formData = {
    username: 'new_staff',
    password: 'abc',
    role: 'operator'
  };

  assert.throws(() => {
    buildCreateUserPayload(formData);
  }, (err) => {
    return err.message === PASSWORD_POLICY.errorMessage &&
           err.validationErrors?.password === PASSWORD_POLICY.errorMessage;
  });
});

test('Add User preserves password characters without trimming upon creation', () => {
  const untrimmed = ' Pass#99 ';
  const formData = {
    username: 'new_staff',
    password: untrimmed,
    role: 'operator',
    counterId: null,
    departmentId: null,
    permissions: { canCallTokens: true }
  };

  const payload = buildCreateUserPayload(formData);
  assert.strictEqual(payload.password, untrimmed);
  assert.strictEqual(payload.username, 'new_staff');
});

// ----------------------------------------------------------------------------
// Group 4: Reset Password Payload Construction
// ----------------------------------------------------------------------------
console.log('\n--- Group 4: Reset Password Payload Construction ---');

test('Reset Password rejects empty string', () => {
  assert.strictEqual(validateResetPassword('').isValid, false);
  assert.strictEqual(validateResetPassword('').error, PASSWORD_POLICY.requiredMessage);

  assert.throws(() => {
    buildResetPasswordPayload('');
  }, (err) => {
    return err.message === PASSWORD_POLICY.requiredMessage;
  });
});

test('Reset Password rejects short password (< 4 chars)', () => {
  assert.strictEqual(validateResetPassword('xyz').isValid, false);
  assert.strictEqual(validateResetPassword('xyz').error, PASSWORD_POLICY.errorMessage);

  assert.throws(() => {
    buildResetPasswordPayload('xyz');
  }, (err) => {
    return err.message === PASSWORD_POLICY.errorMessage;
  });
});

test('Reset Password preserves untrimmed password characters when valid', () => {
  const untrimmed = '  reset-pass-2026  ';
  const validation = validateResetPassword(untrimmed);
  assert.strictEqual(validation.isValid, true);
  assert.strictEqual(validation.error, null);

  const payload = buildResetPasswordPayload(untrimmed);
  assert.strictEqual(payload.password, untrimmed);
});

// ----------------------------------------------------------------------------
// Group 5: Counter Station Validation
// ----------------------------------------------------------------------------
console.log('\n--- Group 5: Role-Specific Form Validation ---');

test('Counter terminal role requires counterId binding', () => {
  const validation = validateUserForm({ username: 'counter_user', password: 'password123', role: 'counter', counterId: '' }, false);
  assert.strictEqual(validation.isValid, false);
  assert.strictEqual(validation.errors.counterId, 'Please select a physical counter station');
});

test('Non-counter roles do not require counterId binding', () => {
  const validation = validateUserForm({ username: 'admin_user', password: 'password123', role: 'admin' }, false);
  assert.strictEqual(validation.isValid, true);
  assert.strictEqual(validation.errors.counterId, undefined);
});

console.log(`\n======================================================`);
console.log(`🎉 All ${passCount} / ${totalCount} isolated unit tests passed successfully!`);
console.log(`======================================================\n`);
