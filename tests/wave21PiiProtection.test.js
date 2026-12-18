'use strict';

/**
 * ============================================================================
 * QMS Universal — Wave 2.1 PII Protection & Contract Alignment Test Suite
 * ============================================================================
 *
 * Verifies:
 *  1. Exact canonical 47-key prohibited set (Portal 32 + Universal 15 secret keys).
 *  2. Recursive removal of EVERY canonical prohibited key (and casing/separator
 *     variants) from nested `payload`, `actor`, and `metadata` before transmission.
 *  3. Pre-transmission redaction of CNICs, phone numbers, emails, and known
 *     credential formats in legacy `feedback.submitted` (`comments`) and v2
 *     `feedback.submission_created` (`answers[].text_value`).
 *  4. Preservation of legitimate operational identifiers, normal feedback text
 *     (including queue token references and Urdu text), and out-of-scope reason
 *     fields (`hold_reason`, `transfer_reason`, `cancel_reason`, `cleared_reason`,
 *     `reset_reason`).
 *  5. Pre-transmission enforcement in `HeadOfficeSyncPublisher._postBatchToEndpoint`.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');

const {
  PROHIBITED_FIELDS,
  NORMALIZED_PROHIBITED_FIELDS,
  mapOutboxToDomainEvent,
  sanitizePayload,
  sanitizeDomainEvent,
  isProhibitedField
} = require('../backend/services/branchEventMapper');
const { sanitizeFeedbackText } = require('../backend/services/feedbackValidator');
const { HeadOfficeSyncPublisher } = require('../backend/services/headOfficeSyncPublisher');

const CANONICAL_47_KEYS = [
  // Portal 32 keys
  'patient_name',
  'name',
  'applicant_name',
  'customer_name',
  'citizen_name',
  'respondent_name',
  'complainant_name',
  'full_name',
  'first_name',
  'last_name',
  'father_name',
  'patient_phone',
  'phone',
  'phone_number',
  'mobile',
  'contact_number',
  'cnic',
  'national_id',
  'email',
  'email_address',
  'password',
  'encrypted_password',
  'password_hash',
  'device_token',
  'device_login_token',
  'operator_login_token',
  'view_token',
  'session_token',
  'refresh_token',
  'api_key',
  'secret',
  'private_key',
  // Universal additional 15 keys
  'mobile_number',
  'patient_email',
  'user_password',
  'passphrase',
  'pin',
  'user_pin',
  'device_pin',
  'auth_pin',
  'access_token',
  'auth_token',
  'authentication_token',
  'bearer_token',
  'client_secret',
  'api_secret',
  'shared_secret'
];

const SYNTHETIC_SECRETS = [
  { label: 'JWT', raw: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', needle: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' },
  { label: 'Installation key', raw: 'inst_live_0123456789abcdef0123456789abcdef', needle: 'inst_live_0123456789abcdef' },
  { label: 'Activation code', raw: 'ACT-A1B2C3D4-E5F60718', needle: 'ACT-A1B2C3D4-E5F60718' },
  { label: 'Bearer token', raw: 'Bearer superSecretToken987654321', needle: 'superSecretToken987654321' },
  { label: 'Basic auth', raw: 'Basic dXNlcjpzdXBlcnNlY3JldA==', needle: 'dXNlcjpzdXBlcnNlY3JldA==' },
  { label: 'Supabase secret key', raw: 'sb_secret_AbCdEfGhIjKlMnOpQrStUvWx', needle: 'sb_secret_AbCdEfGhIjKlMnOpQrStUvWx' },
  { label: 'Stripe/OpenAI key', raw: 'sk_' + 'live_51H2xYzAbCdEfGhIjKlMnOpQr', needle: 'sk_' + 'live_51H2xYzAbCdEfGhIjKlMnOpQr' },
  { label: 'GitHub PAT', raw: 'ghp_1234567890abcdefghijklmnopqrstuv', needle: 'ghp_1234567890abcdefghijklmnopqrstuv' },
  { label: 'AWS access key', raw: 'AKIAIOSFODNN7EXAMPLE', needle: 'AKIAIOSFODNN7EXAMPLE' },
  { label: 'Google API key', raw: 'AIzaSyD-9tExampleKey1234567890abcdefghi', needle: 'AIzaSyD-9tExampleKey1234567890abcdefghi' },
  { label: 'Slack token', raw: 'xox' + 'b-123456789012-123456789012-AbCdEfGhIjKlMnOp', needle: 'xox' + 'b-123456789012' },
  { label: 'Embedded DB URL creds', raw: 'postgresql://postgres:Sup3rS3cr3tPass@db.internal.local:5432/qms', needle: 'Sup3rS3cr3tPass' },
  { label: 'PEM private key', raw: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----', needle: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw' },
  { label: 'password assignment', raw: 'password=MyS3cr3tP@ss!', needle: 'MyS3cr3tP@ss!' },
  { label: 'api_key assignment', raw: 'api_key: myTopSecretApiKey999', needle: 'myTopSecretApiKey999' },
  { label: 'pin assignment', raw: 'pin=482910', needle: '482910' }
];

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

function toCamelCase(snake) {
  return snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function toKebabCase(snake) {
  return snake.replace(/_/g, '-');
}

function toSpaced(snake) {
  return snake.replace(/_/g, ' ');
}

const CONTEXT = {
  branchId: '11111111-1111-4111-8111-111111111111',
  installationId: 'a0000001-0000-4000-8000-000000000001',
  timezone: 'Asia/Karachi'
};

async function main() {
  console.log('\n======================================================================');
  console.log(' QMS UNIVERSAL — WAVE 2.1 PII PROTECTION & CONTRACT ALIGNMENT TESTS');
  console.log('======================================================================\n');

  await runTest('1. PROHIBITED_FIELDS matches exact 47-key canonical union', () => {
    const expectedSet = new Set(CANONICAL_47_KEYS);
    assert.strictEqual(expectedSet.size, 47, 'Expected list must contain 47 unique keys');
    assert.strictEqual(PROHIBITED_FIELDS.size, 47, `PROHIBITED_FIELDS must have 47 keys, got ${PROHIBITED_FIELDS.size}`);
    for (const k of expectedSet) {
      assert.strictEqual(PROHIBITED_FIELDS.has(k), true, `Missing canonical key: ${k}`);
      assert.strictEqual(isProhibitedField(k), true, `isProhibitedField must match ${k}`);
      assert.strictEqual(isProhibitedField(toCamelCase(k)), true, `isProhibitedField must match camelCase of ${k}`);
      assert.strictEqual(isProhibitedField(k.toUpperCase()), true, `isProhibitedField must match UPPER of ${k}`);
      assert.strictEqual(isProhibitedField(toKebabCase(k)), true, `isProhibitedField must match kebab-case of ${k}`);
      assert.strictEqual(isProhibitedField(toSpaced(k)), true, `isProhibitedField must match spaced ${k}`);
    }
    for (const k of PROHIBITED_FIELDS) {
      assert.strictEqual(expectedSet.has(k), true, `Unexpected extra key in PROHIBITED_FIELDS: ${k}`);
    }
    assert.strictEqual(NORMALIZED_PROHIBITED_FIELDS.size, 47);
  });

  await runTest('2. sanitizeDomainEvent recursively removes all 47 canonical keys from nested payload, actor, and metadata', () => {
    for (const key of CANONICAL_47_KEYS) {
      const variants = [key, toCamelCase(key), key.toUpperCase(), toKebabCase(key), toSpaced(key)];
      for (const variant of variants) {
        const dirtyEvent = {
          event_id: crypto.randomUUID(),
          branch_id: CONTEXT.branchId,
          installation_id: CONTEXT.installationId,
          aggregate_type: 'ticket',
          aggregate_id: crypto.randomUUID(),
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          schema_version: '1.0.0',
          occurred_at: '2026-12-15T12:00:00.000Z',
          payload: {
            ticket_number: 'A101',
            nested: { [variant]: 'SENSITIVE_PAYLOAD_VAL', arr: [{ [variant]: 'SENSITIVE_ARR_VAL', ok: true }] }
          },
          actor: {
            type: 'user',
            username: 'op_1',
            details: { [variant]: 'SENSITIVE_ACTOR_VAL', list: [{ [variant]: 'SENSITIVE_ACTOR_ARR' }] }
          },
          metadata: {
            timezone: 'Asia/Karachi',
            trace: { [variant]: 'SENSITIVE_META_VAL', items: [{ [variant]: 'SENSITIVE_META_ARR', step: 1 }] }
          }
        };

        const cleaned = sanitizeDomainEvent(dirtyEvent);
        const serialized = JSON.stringify(cleaned);
        assert.ok(!serialized.includes('SENSITIVE_PAYLOAD_VAL'), `Leaked ${variant} in payload`);
        assert.ok(!serialized.includes('SENSITIVE_ARR_VAL'), `Leaked ${variant} in payload array`);
        assert.ok(!serialized.includes('SENSITIVE_ACTOR_VAL'), `Leaked ${variant} in actor`);
        assert.ok(!serialized.includes('SENSITIVE_ACTOR_ARR'), `Leaked ${variant} in actor array`);
        assert.ok(!serialized.includes('SENSITIVE_META_VAL'), `Leaked ${variant} in metadata`);
        assert.ok(!serialized.includes('SENSITIVE_META_ARR'), `Leaked ${variant} in metadata array`);
        assert.strictEqual(cleaned.payload.ticket_number, 'A101');
        assert.strictEqual(cleaned.payload.nested.arr[0].ok, true);
        assert.strictEqual(cleaned.actor.username, 'op_1');
        assert.strictEqual(cleaned.metadata.timezone, 'Asia/Karachi');
        assert.strictEqual(cleaned.metadata.trace.items[0].step, 1);

        // Input must remain unmutated
        assert.strictEqual(dirtyEvent.payload.nested[variant], 'SENSITIVE_PAYLOAD_VAL');
        assert.strictEqual(dirtyEvent.actor.details[variant], 'SENSITIVE_ACTOR_VAL');
        assert.strictEqual(dirtyEvent.metadata.trace[variant], 'SENSITIVE_META_VAL');
      }
    }
  });

  await runTest('3. Legacy feedback.submitted mapper redacts CNIC, phone, email, and all credential formats', () => {
    const feedbackId = crypto.randomUUID();
    const outboxRow = {
      id: 201,
      operation_id: crypto.randomUUID(),
      entity_type: 'feedback',
      entity_id: feedbackId,
      operation: 'INSERT',
      aggregate_sequence: 1,
      created_at: '2026-12-15T12:05:00.000Z',
      payload: {
        id: feedbackId,
        ticket_id: crypto.randomUUID(),
        ticket_number: 'A042',
        department_id: crypto.randomUUID(),
        rating: 4,
        categories: ['service_quality'],
        comments: 'Fast help! CNIC 35202-1234567-1 and 35202 7654321 9, call +92 (300) 123-4567 or 03217654321, email citizen@example.org',
        channel: 'dispenser_kiosk',
        idempotency_key: crypto.randomUUID()
      }
    };

    const ev = mapOutboxToDomainEvent(outboxRow, CONTEXT);
    assert.strictEqual(ev.event_type, 'feedback.submitted');
    assert.strictEqual(ev.event_id, outboxRow.operation_id);
    assert.strictEqual(ev.payload.ticket_number_snapshot, 'A042');
    assert.ok(!ev.payload.comments.includes('35202-1234567-1'));
    assert.ok(!ev.payload.comments.includes('35202 7654321 9'));
    assert.ok(!ev.payload.comments.includes('123-4567'));
    assert.ok(!ev.payload.comments.includes('03217654321'));
    assert.ok(!ev.payload.comments.includes('citizen@example.org'));
    assert.ok(ev.payload.comments.includes('Fast help!'));

    for (const secretCase of SYNTHETIC_SECRETS) {
      const credEv = mapOutboxToDomainEvent({
        ...outboxRow,
        operation_id: crypto.randomUUID(),
        payload: { ...outboxRow.payload, comments: `Staff note: ${secretCase.raw} thanks` }
      }, CONTEXT);
      assert.ok(
        !credEv.payload.comments.includes(secretCase.needle),
        `Legacy feedback.submitted leaked ${secretCase.label}: ${credEv.payload.comments}`
      );
      assert.ok(credEv.payload.comments.includes('Staff note:'));
      assert.ok(credEv.payload.comments.includes('thanks'));
    }
  });

  await runTest('4. V2 feedback.submission_created mapper redacts answers[].text_value for PII and all credential formats', () => {
    const subId = crypto.randomUUID();
    const qId = crypto.randomUUID();
    const outboxRow = {
      id: 202,
      operation_id: crypto.randomUUID(),
      entity_type: 'feedback_submission',
      entity_id: subId,
      operation: 'INSERT',
      aggregate_sequence: 1,
      created_at: '2026-12-15T12:10:00.000Z',
      payload: {
        submission: {
          id: subId,
          questionnaire_id: qId,
          questionnaire_version_id: crypto.randomUUID(),
          ticket_id: crypto.randomUUID(),
          ticket_number_snapshot: 'B019',
          department_id: crypto.randomUUID(),
          department_name_snapshot: 'Passport Desk',
          channel: 'dispenser',
          origin_source: 'branch_dispenser',
          overall_score: 85,
          rating_equivalent: 4.4,
          is_complaint: false,
          idempotency_key: crypto.randomUUID()
        },
        answers: [
          { question_id: crypto.randomUUID(), question_key: 'overall', question_type: 'rating', numeric_value: 5, normalized_score: 100 },
          {
            question_id: crypto.randomUUID(),
            question_key: 'comments',
            question_type: 'free_text',
            text_value: 'Polite staff. CNIC 61101-9876543-2 phone 0300-5551234 email user.test@clinic.pk'
          }
        ]
      }
    };

    const ev = mapOutboxToDomainEvent(outboxRow, CONTEXT);
    assert.strictEqual(ev.event_type, 'feedback.submission_created');
    assert.strictEqual(ev.payload.answers.length, 2);
    assert.strictEqual(ev.payload.answers[0].numeric_value, 5);
    const txt = ev.payload.answers[1].text_value;
    assert.ok(txt.includes('Polite staff.'));
    assert.ok(!txt.includes('61101-9876543-2'));
    assert.ok(!txt.includes('0300-5551234'));
    assert.ok(!txt.includes('user.test@clinic.pk'));

    for (const secretCase of SYNTHETIC_SECRETS) {
      const credEv = mapOutboxToDomainEvent({
        ...outboxRow,
        operation_id: crypto.randomUUID(),
        payload: {
          ...outboxRow.payload,
          answers: [
            outboxRow.payload.answers[0],
            {
              question_id: crypto.randomUUID(),
              question_key: 'comments',
              question_type: 'free_text',
              text_value: `Feedback text ${secretCase.raw} end`
            }
          ]
        }
      }, CONTEXT);
      const ansText = credEv.payload.answers[1].text_value;
      assert.ok(
        !ansText.includes(secretCase.needle),
        `V2 feedback.submission_created leaked ${secretCase.label}: ${ansText}`
      );
      assert.ok(ansText.includes('Feedback text'));
      assert.ok(ansText.includes('end'));
    }
  });

  await runTest('5. Legitimate operational identifiers, normal feedback text (incl. queue token refs & Urdu), and out-of-scope reason fields remain intact', () => {
    const normalEn = 'My token is A001 (Token: B025) at Counter 3 on 2026-12-15. Wait time was 12 minutes, 5/5 stars!';
    const normalUr = 'آپ کی سروس بہت اچھی تھی، ٹکٹ A005 جلدی مکمل ہوا';
    assert.strictEqual(sanitizeFeedbackText(normalEn, 500), normalEn);
    assert.strictEqual(sanitizeFeedbackText(normalUr, 500), normalUr);

    // Out-of-scope operational reason fields must NOT be altered in Wave 2.1
    const ticketId = crypto.randomUUID();
    const deptA = crypto.randomUUID();
    const deptB = crypto.randomUUID();

    const heldEv = mapOutboxToDomainEvent({
      id: 301,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      aggregate_sequence: 2,
      payload: { id: ticketId, ticket_number: 'A101', status: 'hold', department_id: deptA, hold_reason: 'Waiting for documents 03001234567' }
    }, CONTEXT);
    assert.strictEqual(heldEv.payload.hold_reason, 'Waiting for documents 03001234567');

    const xferEv = mapOutboxToDomainEvent({
      id: 302,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      aggregate_sequence: 3,
      payload: { id: ticketId, ticket_number: 'A101', status: 'waiting', previous_department_id: deptA, department_id: deptB, transfer_reason: 'Escalated to desk 2' }
    }, CONTEXT);
    assert.strictEqual(xferEv.payload.transfer_reason, 'Escalated to desk 2');

    const cancelEv = mapOutboxToDomainEvent({
      id: 303,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      aggregate_sequence: 4,
      payload: { id: ticketId, ticket_number: 'A101', status: 'cancelled', department_id: deptB, cancel_reason: 'No show after 3 calls' }
    }, CONTEXT);
    assert.strictEqual(cancelEv.payload.cancel_reason, 'No show after 3 calls');

    const clearedEv = mapOutboxToDomainEvent({
      id: 304,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      aggregate_sequence: 5,
      payload: { id: ticketId, ticket_number: 'A101', status: 'cleared', department_id: deptB, queue_close_reason: 'Closing sweep' }
    }, CONTEXT);
    assert.strictEqual(clearedEv.payload.cleared_reason, 'Closing sweep');

    const resetEv = mapOutboxToDomainEvent({
      id: 305,
      operation_id: crypto.randomUUID(),
      entity_type: 'branch_reset_boundaries',
      entity_id: CONTEXT.branchId,
      operation: 'RESET_ALL_TICKETS',
      aggregate_sequence: 1,
      payload: { previous_sequence: 50, new_sequence: 0, reset_reason: 'Daily start' }
    }, CONTEXT);
    assert.strictEqual(resetEv.payload.reset_reason, 'Daily start');
  });

  await runTest('6. HeadOfficeSyncPublisher._postBatchToEndpoint sanitizes payload, actor, metadata, and feedback text before HTTP transmission', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllowHttp = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
    process.env.NODE_ENV = 'test';
    process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';

    let receivedBody = null;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        receivedBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, accepted_count: receivedBody.length, accepted_ids: receivedBody.map((e) => e.event_id) }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const pub = new HeadOfficeSyncPublisher();
      const eventId = crypto.randomUUID();
      const rawDirtyEvent = {
        event_id: eventId,
        branch_id: CONTEXT.branchId,
        installation_id: CONTEXT.installationId,
        aggregate_type: 'feedback',
        aggregate_id: crypto.randomUUID(),
        aggregate_sequence: 1,
        event_type: 'feedback.submitted',
        schema_version: '1.0.0',
        occurred_at: '2026-12-15T12:30:00.000Z',
        actor: { role: 'citizen_kiosk', clientSecret: 'LEAK_ACTOR_SECRET', apiKey: 'LEAK_ACTOR_APIKEY' },
        metadata: { timezone: 'Asia/Karachi', nested: { passphrase: 'LEAK_META_PASSPHRASE', mobile: '03009998888' } },
        payload: {
          feedback_id: crypto.randomUUID(),
          rating: 5,
          comments: 'Good! CNIC 35202-1234567-1 key inst_live_abcdef0123456789abcdef',
          applicant_name: 'LEAK_PAYLOAD_NAME',
          accessToken: 'LEAK_PAYLOAD_TOKEN'
        }
      };

      const resp = await pub._postBatchToEndpoint(
        { endpoint: `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`, apiKey: 'inst_live_test_key_0123456789abcdef0123456789' },
        [rawDirtyEvent],
        { allowTestLoopback: true }
      );
      assert.strictEqual(resp.statusCode, 200);
      assert.ok(Array.isArray(receivedBody) && receivedBody.length === 1);
      const wireStr = JSON.stringify(receivedBody[0]);
      assert.ok(!wireStr.includes('LEAK_ACTOR_SECRET'));
      assert.ok(!wireStr.includes('LEAK_ACTOR_APIKEY'));
      assert.ok(!wireStr.includes('LEAK_META_PASSPHRASE'));
      assert.ok(!wireStr.includes('03009998888'));
      assert.ok(!wireStr.includes('LEAK_PAYLOAD_NAME'));
      assert.ok(!wireStr.includes('LEAK_PAYLOAD_TOKEN'));
      assert.ok(!wireStr.includes('35202-1234567-1'));
      assert.ok(!wireStr.includes('inst_live_abcdef0123456789abcdef'));
      assert.strictEqual(receivedBody[0].event_id, eventId);
      assert.strictEqual(receivedBody[0].actor.role, 'citizen_kiosk');
      assert.strictEqual(receivedBody[0].metadata.timezone, 'Asia/Karachi');
      assert.ok(receivedBody[0].payload.comments.includes('Good!'));
    } finally {
      server.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevAllowHttp === undefined) delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE; else process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = prevAllowHttp;
    }
  });

  console.log('\n======================================================================');
  if (failed === 0) {
    console.log(` ALL ${passed} QMS UNIVERSAL WAVE 2.1 PRIVACY TESTS PASSED!`);
  } else {
    console.error(` ${failed} of ${passed + failed} QMS UNIVERSAL WAVE 2.1 PRIVACY TESTS FAILED!`);
    process.exitCode = 1;
  }
  console.log('======================================================================\n');
}

main();
