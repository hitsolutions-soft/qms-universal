'use strict';

/**
 * ============================================================================
 * QMS Universal — Milestone M2.4-C Phase 02C-A
 * Dedicated Adversarial & Security Test Suite:
 * Recursive Payload Sanitization & Sensitive-Field Normalization
 * ============================================================================
 */

const assert = require('assert');
const path = require('path');
const {
  sanitizePayload,
  mapOutboxToDomainEvent,
  computeTicketAggregateSequence,
  PROHIBITED_FIELDS,
  NORMALIZED_PROHIBITED_FIELDS,
  normalizeKey,
  isProhibitedField
} = require('../backend/services/branchEventMapper');

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`    ${err.message}`);
    failedTests++;
  }
}

async function runAsyncTest(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`    ${err.message}`);
    failedTests++;
  }
}

console.log('============================================================');
console.log('M2.4-C Phase 02C-A: Event Payload Sanitizer Security Test Suite');
console.log('============================================================\n');

// ============================================================================
// 1. RECURSIVE ARRAY TRAVERSAL TESTS
// ============================================================================
console.log('--- 1. Recursive Array Traversal ---');

runTest('1.1 Sensitive object inside top-level array', () => {
  const input = [
    { patient_name: 'John Doe', safe_metric: 10 },
    { password: 'plain_secret', label: 'Item 2' }
  ];
  const output = sanitizePayload(input);
  assert(Array.isArray(output), 'Output must be an array');
  assert.strictEqual(output.length, 2);
  assert.strictEqual(output[0].patient_name, undefined);
  assert.strictEqual(output[0].safe_metric, 10);
  assert.strictEqual(output[1].password, undefined);
  assert.strictEqual(output[1].label, 'Item 2');
});

runTest('1.2 Sensitive object inside nested array', () => {
  const input = {
    batch_id: 'batch-01',
    records: [
      [
        { patientName: 'Alice', cnic: '12345-6789012-3', score: 95 },
        { session_token: 'sess_abc', valid: true }
      ]
    ]
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.batch_id, 'batch-01');
  assert(Array.isArray(output.records), 'records must be an array');
  assert(Array.isArray(output.records[0]), 'nested records must be an array');
  assert.strictEqual(output.records[0][0].patientName, undefined);
  assert.strictEqual(output.records[0][0].cnic, undefined);
  assert.strictEqual(output.records[0][0].score, 95);
  assert.strictEqual(output.records[0][1].session_token, undefined);
  assert.strictEqual(output.records[0][1].valid, true);
});

runTest('1.3 Array inside an object containing sensitive fields', () => {
  const input = {
    patient_phone: '03001234567',
    ticket_id: 't-100',
    tags: [
      { pin: '1234', tag_name: 'VIP' },
      { nationalId: '999', tag_name: 'FastTrack' }
    ]
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.patient_phone, undefined, 'Root patient_phone must be scrubbed');
  assert.strictEqual(output.ticket_id, 't-100');
  assert.strictEqual(output.tags.length, 2);
  assert.strictEqual(output.tags[0].pin, undefined);
  assert.strictEqual(output.tags[0].tag_name, 'VIP');
  assert.strictEqual(output.tags[1].nationalId, undefined);
  assert.strictEqual(output.tags[1].tag_name, 'FastTrack');
});

runTest('1.4 Multiple nested arrays and objects (3+ levels)', () => {
  const input = {
    level1: {
      level2_arr: [
        {
          level3: {
            level4_arr: [
              { password: 'deep_pass', secret: 'deep_secret', safe_data: 'retained' }
            ]
          }
        }
      ]
    }
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.level1.level2_arr[0].level3.level4_arr[0].password, undefined);
  assert.strictEqual(output.level1.level2_arr[0].level3.level4_arr[0].secret, undefined);
  assert.strictEqual(output.level1.level2_arr[0].level3.level4_arr[0].safe_data, 'retained');
});

runTest('1.5 Mixed primitive and object array elements', () => {
  const input = {
    categories: [
      'billing',
      123,
      true,
      { operator_login_token: 'op_tok', category_id: 'cat-9' },
      null,
      'support'
    ]
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.categories[0], 'billing');
  assert.strictEqual(output.categories[1], 123);
  assert.strictEqual(output.categories[2], true);
  assert.strictEqual(output.categories[3].operator_login_token, undefined);
  assert.strictEqual(output.categories[3].category_id, 'cat-9');
  assert.strictEqual(output.categories[4], null, 'Null element in array must be preserved');
  assert.strictEqual(output.categories[5], 'support');
});

runTest('1.6 Empty arrays preserved', () => {
  const input = { empty_list: [], nested: { also_empty: [] } };
  const output = sanitizePayload(input);
  assert(Array.isArray(output.empty_list) && output.empty_list.length === 0);
  assert(Array.isArray(output.nested.also_empty) && output.nested.also_empty.length === 0);
});

runTest('1.7 Null and undefined values handled safely', () => {
  assert.deepStrictEqual(sanitizePayload(null), {});
  assert.deepStrictEqual(sanitizePayload(undefined), {});
  assert.deepStrictEqual(sanitizePayload('not_an_object'), {});
  assert.deepStrictEqual(sanitizePayload(12345), {});

  const objWithNull = { safe: 'ok', null_field: null, undef_field: undefined };
  const output = sanitizePayload(objWithNull);
  assert.strictEqual(output.safe, 'ok');
  assert.strictEqual(output.null_field, undefined, 'Null object properties should be omitted');
  assert.strictEqual(output.undef_field, undefined);
});

runTest('1.8 Multiple levels of nesting in arrays', () => {
  const input = [
    [
      [
        { device_token: 'dev_123', safe: 'level3' }
      ]
    ]
  ];
  const output = sanitizePayload(input);
  assert.strictEqual(output[0][0][0].device_token, undefined);
  assert.strictEqual(output[0][0][0].safe, 'level3');
});

// ============================================================================
// 2. FIELD-NAME NORMALIZATION TESTS
// ============================================================================
console.log('\n--- 2. Sensitive-Field Name Normalization ---');

runTest('2.1 snake_case sensitive fields', () => {
  const input = {
    patient_name: 'Ali',
    patient_phone: '03001234567',
    device_token: 'tok-1',
    access_token: 'acc-1',
    refresh_token: 'ref-1',
    encrypted_password: 'enc',
    user_password: 'up',
    safe_col: 100
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.patient_name, undefined);
  assert.strictEqual(output.patient_phone, undefined);
  assert.strictEqual(output.device_token, undefined);
  assert.strictEqual(output.access_token, undefined);
  assert.strictEqual(output.refresh_token, undefined);
  assert.strictEqual(output.encrypted_password, undefined);
  assert.strictEqual(output.user_password, undefined);
  assert.strictEqual(output.safe_col, 100);
});

runTest('2.2 camelCase sensitive fields', () => {
  const input = {
    patientName: 'Bader',
    patientPhone: '+923000000000',
    deviceToken: 'dev-tok-2',
    accessToken: 'acc-tok-2',
    refreshToken: 'ref-tok-2',
    operatorLoginToken: 'op-tok-2',
    deviceLoginToken: 'dev-login-2',
    viewToken: 'view-tok-2',
    sessionToken: 'sess-tok-2',
    encryptedPassword: 'pass',
    nationalId: '12345',
    userPin: '4321',
    devicePin: '9999',
    safeField: 'retained'
  };
  const output = sanitizePayload(input);
  for (const k of Object.keys(input)) {
    if (k === 'safeField') {
      assert.strictEqual(output[k], 'retained');
    } else {
      assert.strictEqual(output[k], undefined, `camelCase key ${k} must be scrubbed`);
    }
  }
});

runTest('2.3 PascalCase sensitive fields', () => {
  const input = {
    PatientName: 'Zainab',
    PatientPhone: '03001112233',
    DeviceToken: 'dev-tok-3',
    AccessToken: 'acc-tok-3',
    RefreshToken: 'ref-tok-3',
    Password: 'secret_pass',
    Pin: '1122',
    Secret: 'crypt_sec',
    RetainedData: 'yes'
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.PatientName, undefined);
  assert.strictEqual(output.PatientPhone, undefined);
  assert.strictEqual(output.DeviceToken, undefined);
  assert.strictEqual(output.AccessToken, undefined);
  assert.strictEqual(output.RefreshToken, undefined);
  assert.strictEqual(output.Password, undefined);
  assert.strictEqual(output.Pin, undefined);
  assert.strictEqual(output.Secret, undefined);
  assert.strictEqual(output.RetainedData, 'yes');
});

runTest('2.4 UPPER_SNAKE_CASE sensitive fields', () => {
  const input = {
    PATIENT_NAME: 'Tariq',
    PATIENT_PHONE: '03009998877',
    DEVICE_TOKEN: 'dev-tok-4',
    ACCESS_TOKEN: 'acc-tok-4',
    REFRESH_TOKEN: 'ref-tok-4',
    NATIONAL_ID: '42000-1111111-1',
    SAFE_METRIC: 99
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.PATIENT_NAME, undefined);
  assert.strictEqual(output.PATIENT_PHONE, undefined);
  assert.strictEqual(output.DEVICE_TOKEN, undefined);
  assert.strictEqual(output.ACCESS_TOKEN, undefined);
  assert.strictEqual(output.REFRESH_TOKEN, undefined);
  assert.strictEqual(output.NATIONAL_ID, undefined);
  assert.strictEqual(output.SAFE_METRIC, 99);
});

runTest('2.5 kebab-case sensitive fields', () => {
  const input = {
    'patient-name': 'Fatima',
    'patient-phone': '03005554433',
    'device-token': 'dev-tok-5',
    'access-token': 'acc-tok-5',
    'refresh-token': 'ref-tok-5',
    'session-token': 'sess-tok-5',
    'safe-metric': 'good'
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output['patient-name'], undefined);
  assert.strictEqual(output['patient-phone'], undefined);
  assert.strictEqual(output['device-token'], undefined);
  assert.strictEqual(output['access-token'], undefined);
  assert.strictEqual(output['refresh-token'], undefined);
  assert.strictEqual(output['session-token'], undefined);
  assert.strictEqual(output['safe-metric'], 'good');
});

runTest('2.6 Space-separated sensitive field names', () => {
  const input = {
    'patient name': 'Kamran',
    'patient phone': '03002223344',
    'device token': 'dev-tok-6',
    'access token': 'acc-tok-6',
    'refresh token': 'ref-tok-6',
    'user pin': '5555',
    'safe header': 'allow'
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output['patient name'], undefined);
  assert.strictEqual(output['patient phone'], undefined);
  assert.strictEqual(output['device token'], undefined);
  assert.strictEqual(output['access token'], undefined);
  assert.strictEqual(output['refresh token'], undefined);
  assert.strictEqual(output['user pin'], undefined);
  assert.strictEqual(output['safe header'], 'allow');
});

runTest('2.7 Password and PIN variants coverage', () => {
  const input = {
    password: 'p1',
    Password: 'p2',
    PASSWORD: 'p3',
    encrypted_password: 'p4',
    encryptedPassword: 'p5',
    user_password: 'p6',
    userPassword: 'p7',
    passphrase: 'p8',
    pin: '1',
    Pin: '2',
    PIN: '3',
    user_pin: '4',
    userPin: '5',
    device_pin: '6',
    devicePin: '7',
    auth_pin: '8',
    authPin: '9',
    legitimate_ping: 'ping_response'
  };
  const output = sanitizePayload(input);
  for (const [k, v] of Object.entries(input)) {
    if (k === 'legitimate_ping') {
      assert.strictEqual(output[k], 'ping_response', 'legitimate_ping must not be removed');
    } else {
      assert.strictEqual(output[k], undefined, `Sensitive key ${k} must be removed`);
    }
  }
});

// ============================================================================
// 3. PRESERVATION & MUTATION SAFETY TESTS
// ============================================================================
console.log('\n--- 3. Preservation & Mutation Safety ---');

runTest('3.1 Legitimate business fields remain untouched', () => {
  const legitimatePayload = {
    ticket_id: 't-999',
    ticket_number: 'A001',
    department_id: 'dept-01',
    department_name: 'Outpatient Care',
    counter_id: 'cnt-01',
    counter_number: 1,
    counter_name: 'General Counter 1',
    operator_username: 'op_alice',
    qr_token_hash: 'sha256_hash_value_for_verification',
    idempotency_key: 'idem_key_123',
    client_request_id: 'req_456',
    priority: 'high',
    priority_score: 10,
    estimated_wait_time: 15,
    wait_duration_seconds: 120,
    service_duration_seconds: 300,
    is_auto_completed: false,
    categories: ['consultation', 'follow_up'],
    comments: 'Smooth service',
    channel: 'kiosk',
    reset_type: 'global',
    reset_reason: 'End of day reset',
    reset_by: 'admin_user',
    reset_boundary_at: '2026-11-27T12:00:00Z',
    source_outbox_id: 12345
  };

  const output = sanitizePayload(legitimatePayload);
  for (const [key, val] of Object.entries(legitimatePayload)) {
    assert.deepStrictEqual(output[key], val, `Legitimate field "${key}" must be preserved exactly`);
  }
});

runTest('3.2 Original array order is preserved', () => {
  const input = {
    ordered_items: [
      { id: 10, name: 'Redact me', label: 'First' },
      { id: 20, label: 'Second' },
      { id: 30, patientPhone: '123', label: 'Third' },
      { id: 40, label: 'Fourth' }
    ]
  };
  const output = sanitizePayload(input);
  assert.strictEqual(output.ordered_items.length, 4);
  assert.strictEqual(output.ordered_items[0].label, 'First');
  assert.strictEqual(output.ordered_items[0].name, undefined);
  assert.strictEqual(output.ordered_items[1].label, 'Second');
  assert.strictEqual(output.ordered_items[2].label, 'Third');
  assert.strictEqual(output.ordered_items[2].patientPhone, undefined);
  assert.strictEqual(output.ordered_items[3].label, 'Fourth');
});

runTest('3.3 Original input object is NOT mutated (Pure Function)', () => {
  const deepCopy = (obj) => JSON.parse(JSON.stringify(obj));
  const rawInput = {
    patientName: 'Must Not Mutate',
    nested: {
      password: 'Must Not Mutate',
      arr: [{ secret: 'Must Not Mutate', value: 123 }]
    }
  };
  const snapshotBefore = deepCopy(rawInput);

  const sanitized = sanitizePayload(rawInput);

  assert.deepStrictEqual(rawInput, snapshotBefore, 'Original input must remain completely unmutated');
  assert.strictEqual(sanitized.patientName, undefined);
  assert.strictEqual(sanitized.nested.password, undefined);
  assert.strictEqual(sanitized.nested.arr[0].secret, undefined);
  assert.strictEqual(sanitized.nested.arr[0].value, 123);
  assert.notStrictEqual(sanitized.nested.arr, rawInput.nested.arr, 'Arrays must be fresh instances');
  assert.notStrictEqual(sanitized.nested, rawInput.nested, 'Objects must be fresh instances');
});

runTest('3.4 Repeated sanitization is safe and deterministic (Idempotent)', () => {
  const dirty = {
    ticket_id: 't-01',
    patientName: 'Ali',
    items: [{ password: 'secret', name: 'Item', val: 10 }]
  };
  const pass1 = sanitizePayload(dirty);
  const pass2 = sanitizePayload(pass1);
  const pass3 = sanitizePayload(pass2);

  assert.deepStrictEqual(pass1, pass2, 'Sanitizer must be idempotent (pass 1 vs 2)');
  assert.deepStrictEqual(pass2, pass3, 'Sanitizer must be idempotent (pass 2 vs 3)');
});

// ============================================================================
// 4. CANONICAL DOMAIN EVENT INTEGRATION TESTS
// ============================================================================
console.log('\n--- 4. Canonical Domain Event Integration ---');

const mockContext = {
  branchId: 'b-lahore-01',
  installationId: 'inst_live_12345678',
  timezone: 'Asia/Karachi'
};

runTest('4.1 Ticket created event with nested arrays and sensitive fields', () => {
  const outboxRow = {
    id: 101,
    operation_id: 'op-001',
    entity_type: 'ticket',
    operation: 'INSERT',
    payload: JSON.stringify({
      id: 'ticket-uuid-001',
      ticket_number: 'A001',
      department_id: 'dept-opd',
      dispenser_id: 'disp-01',
      priority: 'urgent',
      priority_score: 99,
      estimated_wait_time: 10,
      qr_token_hash: 'qr_sha256_legit',
      patient_name: 'Sensitive Name',
      patientName: 'Sensitive Name 2',
      patientPhone: '03001234567',
      created_at: '2026-11-27T10:00:00.000Z'
    })
  };

  const domainEvent = mapOutboxToDomainEvent(outboxRow, mockContext);
  assert.strictEqual(domainEvent.event_type, 'ticket.created');
  assert.strictEqual(domainEvent.payload.ticket_id, 'ticket-uuid-001');
  assert.strictEqual(domainEvent.payload.qr_token_hash, 'qr_sha256_legit', 'qr_token_hash must be preserved');
  assert.strictEqual(domainEvent.payload.patient_name, undefined);
  assert.strictEqual(domainEvent.payload.patientName, undefined);
  assert.strictEqual(domainEvent.payload.patientPhone, undefined);
});

runTest('4.2 Feedback submitted event with categories array containing object items', () => {
  const outboxRow = {
    id: 102,
    operation_id: 'op-002',
    entity_type: 'feedback',
    operation: 'INSERT',
    payload: JSON.stringify({
      id: 'fb-001',
      ticket_id: 't-123',
      ticket_number: 'A001',
      department_id: 'dept-01',
      rating: 5,
      categories: [
        { name: 'Dr. John Doe', patientPhone: '03001234567', label: 'Doctor Behavior' },
        'Cleanliness'
      ],
      comments: 'Excellent service',
      idempotency_key: 'idem_fb_1'
    })
  };

  const domainEvent = mapOutboxToDomainEvent(outboxRow, mockContext);
  assert.strictEqual(domainEvent.event_type, 'feedback.submitted');
  assert.strictEqual(domainEvent.payload.categories.length, 2);
  assert.strictEqual(domainEvent.payload.categories[0].name, undefined, 'Name inside categories array must be scrubbed');
  assert.strictEqual(domainEvent.payload.categories[0].patientPhone, undefined, 'patientPhone inside categories array must be scrubbed');
  assert.strictEqual(domainEvent.payload.categories[0].label, 'Doctor Behavior', 'Legitimate label inside categories array must be retained');
  assert.strictEqual(domainEvent.payload.categories[1], 'Cleanliness');
  assert.strictEqual(domainEvent.payload.idempotency_key, 'idem_fb_1');
});

runTest('4.3 Sequence reset event with admin metadata', () => {
  const outboxRow = {
    id: 103,
    operation_id: 'op-003',
    entity_type: 'system_settings',
    operation: 'RESET_ALL_TICKETS',
    payload: JSON.stringify({
      previous_sequence: 100,
      new_sequence: 0,
      reset_by: 'admin_user',
      password: 'admin_password_leak',
      sessionToken: 'sess_leak',
      reset_reason: 'Daily closing'
    })
  };

  const domainEvent = mapOutboxToDomainEvent(outboxRow, mockContext);
  assert.strictEqual(domainEvent.event_type, 'sequence.global_reset');
  assert.strictEqual(domainEvent.payload.reset_type, 'global');
  assert.strictEqual(domainEvent.payload.reset_by, 'admin_user');
  assert.strictEqual(domainEvent.payload.password, undefined);
  assert.strictEqual(domainEvent.payload.sessionToken, undefined);
});

runTest('4.4 Counter event with operator details', () => {
  const outboxRow = {
    id: 104,
    operation_id: 'op-004',
    entity_type: 'counter',
    operation: 'UPDATE',
    payload: JSON.stringify({
      id: 'cnt-1',
      counter_number: 1,
      name: 'Counter 1',
      username: 'op_zain',
      operatorLoginToken: 'leak_op_token',
      deviceToken: 'leak_dev_token',
      status: 'active'
    })
  };

  const domainEvent = mapOutboxToDomainEvent(outboxRow, mockContext);
  assert.strictEqual(domainEvent.event_type, 'counter.status_changed');
  assert.strictEqual(domainEvent.payload.counter_name, 'Counter 1');
  assert.strictEqual(domainEvent.payload.operator_username, 'op_zain');
  assert.strictEqual(domainEvent.payload.operatorLoginToken, undefined);
  assert.strictEqual(domainEvent.payload.deviceToken, undefined);
});

// ============================================================================
// FINAL SUMMARY
// ============================================================================
console.log('\n============================================================');
console.log(`Test Results: ${passedTests} passed, ${failedTests} failed (Total: ${totalTests})`);
console.log('============================================================');

if (failedTests > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
