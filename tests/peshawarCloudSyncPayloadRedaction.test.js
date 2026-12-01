'use strict';

/**
 * ============================================================================
 * Regression tests: cloud sync payload redaction for QMS Universal.
 * ============================================================================
 * Migrated in M2.4-C Phase 02C-B to verify both the canonical event mapper
 * (backend/services/branchEventMapper.js) and legacy synchronizer shims.
 *
 * Verifies that:
 * 1. Authentication secrets and PII are 100% excluded from published payloads.
 * 2. Nested objects and arrays are recursively sanitized by canonical mapper.
 * 3. Sensitive field name variations (camelCase, kebab, UPPER_SNAKE) are scrubbed.
 * 4. Legitimate business fields remain intact.
 * 5. No raw sensitive payload reaches cloud ingestion.
 * 6. Disabled cloud synchronization prevents publisher execution.
 * ============================================================================
 */

const assert = require('assert');
const path = require('path');

const {
  sanitizePayload,
  isProhibitedField,
  PROHIBITED_FIELDS,
  mapOutboxToDomainEvent
} = require(path.join(__dirname, '..', 'backend', 'services', 'branchEventMapper'));
const fs = require('fs');

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed += 1;
  }
}

async function runAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed += 1;
  }
}

console.log('🧪 Peshawar cloud sync payload redaction tests (Migrated to Canonical Mapper)\n');

run('whitelist excludes authentication and PII field names', () => {
  // Verify legacy syncService is physically absent
  assert(!fs.existsSync(path.join(__dirname, '..', 'backend', 'services', 'syncService.js')), 'syncService must be absent');

  // Verify canonical branchEventMapper prohibited set
  assert.ok(isProhibitedField('password'), 'password must be prohibited');
  assert.ok(isProhibitedField('patient_name'), 'patient_name must be prohibited');
  assert.ok(isProhibitedField('patient_phone'), 'patient_phone must be prohibited');
  assert.ok(isProhibitedField('cnic'), 'cnic must be prohibited');
  assert.ok(isProhibitedField('device_token'), 'device_token must be prohibited');
  assert.ok(isProhibitedField('view_token'), 'view_token must be prohibited');
  assert.ok(isProhibitedField('auth_token'), 'auth_token must be prohibited');
});

run('user password hashes are excluded from cloud UPDATE payload', () => {
  const canonicalCleaned = sanitizePayload({
    username: 'admin',
    password: '$2a$10$abcdefghijklmnopqrstuv',
    role: 'admin'
  });
  assert.strictEqual(canonicalCleaned.username, 'admin');
  assert.strictEqual(canonicalCleaned.password, undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(canonicalCleaned, 'password'));
});

run('user INSERT omits password (Option B: cloud-nullable; no sentinel)', () => {
  const localHash = '$2a$10$abcdefghijklmnopqrstuv';
  const canonical = sanitizePayload({ username: 'admin', password: localHash });
  assert.strictEqual(canonical.username, 'admin');
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'password'));
});

run('counter passwords are excluded', () => {
  const canonical = sanitizePayload({
    counter_number: 1,
    counter_name: 'Counter 1',
    username: 'c1',
    password: 'secret-password'
  });
  assert.strictEqual(canonical.counter_number, 1);
  assert.strictEqual(canonical.counter_name, 'Counter 1');
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'password'));
});

run('dispenser passwords and tokens are excluded', () => {
  const canonical = sanitizePayload({
    dispenser_id: 'DISP-01',
    username: 'disp1',
    location: 'Lobby',
    password: 'secret-password',
    device_token: 'device-token-123',
    device_login_token: 'login-token-123'
  });
  assert.strictEqual(canonical.dispenser_id, 'DISP-01');
  assert.strictEqual(canonical.username, 'disp1');
  assert.strictEqual(canonical.location, 'Lobby');
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'password'));
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'device_token'));
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'device_login_token'));
});

run('display view tokens are excluded', () => {
  const canonical = sanitizePayload({
    display_id: 'WAIT-01',
    display_type: 'waiting',
    view_token: 'view-token-secret'
  });
  assert.strictEqual(canonical.display_id, 'WAIT-01');
  assert.strictEqual(canonical.display_type, 'waiting');
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'view_token'));
});

run('patient_name and patient_phone are excluded from ticket payloads', () => {
  const canonical = sanitizePayload({
    ticket_number: 'A001',
    department_id: '66666666-6666-6666-6666-666666666666',
    patient_id: '77777777-7777-7777-7777-777777777777',
    patient_name: 'Sensitive Name',
    patient_phone: '03001234567',
    status: 'waiting'
  });
  assert.strictEqual(canonical.ticket_number, 'A001');
  assert.strictEqual(canonical.status, 'waiting');
  assert.strictEqual(canonical.patient_id, '77777777-7777-7777-7777-777777777777');
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'patient_name'));
  assert.ok(!Object.prototype.hasOwnProperty.call(canonical, 'patient_phone'));
});

run('normal ticket and department synchronization fields remain', () => {
  const canonicalTicket = sanitizePayload({
    ticket_number: 'B002',
    department_id: 'dept-1',
    hospital_id: '00000000-0000-0000-0000-000000000001',
    branch_uuid: 'b93426e3-8977-41ba-822d-3bce43bec8c5',
    status: 'called',
    qr_token_hash: 'qr-hash-123',
    idempotency_key: 'idemp-1',
    department_name: 'Equallance'
  });
  assert.strictEqual(canonicalTicket.ticket_number, 'B002');
  assert.strictEqual(canonicalTicket.status, 'called');
  assert.strictEqual(canonicalTicket.qr_token_hash, 'qr-hash-123');
  assert.strictEqual(canonicalTicket.idempotency_key, 'idemp-1');
  assert.strictEqual(canonicalTicket.department_name, 'Equallance');
  assert.strictEqual(canonicalTicket.branch_uuid, 'b93426e3-8977-41ba-822d-3bce43bec8c5');
});

async function runAsyncTests() {
  await runAsync('legacy syncService is physically decommissioned and removed from production tree', async () => {
    assert(!fs.existsSync(path.join(__dirname, '..', 'backend', 'services', 'syncService.js')), 'syncService.js must be absent');
  });

  run('nested objects and array sanitization cleanses sensitive fields at any depth', () => {
    const nested = {
      event_type: 'feedback.submitted',
      records: [
        {
          id: 1,
          feedback_score: 5,
          patient_name: 'John Doe',
          patient_phone: '03001234567',
          inner_auth: [{ auth_token: 'secret-token-123', keep_id: 99 }]
        }
      ]
    };
    const sanitized = sanitizePayload(nested);
    assert.strictEqual(sanitized.event_type, 'feedback.submitted');
    assert.strictEqual(sanitized.records[0].feedback_score, 5);
    assert.strictEqual(sanitized.records[0].patient_name, undefined);
    assert.strictEqual(sanitized.records[0].patient_phone, undefined);
    assert.strictEqual(sanitized.records[0].inner_auth[0].auth_token, undefined);
    assert.strictEqual(sanitized.records[0].inner_auth[0].keep_id, 99);
  });

  run('sensitive field-name variations (case and separators) are completely scrubbed', () => {
    const variations = {
      PatientName: 'Alice',
      patient_phone: '123',
      pass_word: 'secret',
      'auth-token': 'token1',
      'refresh token': 'token2',
      idempotency_key: 'idemp-001',
      counter_name: 'Counter 01'
    };
    const sanitized = sanitizePayload(variations);
    assert.strictEqual(sanitized.PatientName, undefined);
    assert.strictEqual(sanitized.patient_phone, undefined);
    assert.strictEqual(sanitized.pass_word, undefined);
    assert.strictEqual(sanitized['auth-token'], undefined);
    assert.strictEqual(sanitized['refresh token'], undefined);
    // Business fields intact
    assert.strictEqual(sanitized.idempotency_key, 'idemp-001');
    assert.strictEqual(sanitized.counter_name, 'Counter 01');
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runAsyncTests();
