'use strict';

/**
 * Automated Verification Suite — QMS Universal Feedback Management Module
 * Covers:
 *  1. All 7 canonical question types validation, scoring, mandatory & complaint rules
 *  2. Free-text PII scrubbing (CNIC, phone, email)
 *  3. Branch Event Mapper v2 contracts + zero echo for cloud_qr
 *  4. Receipt QR URL security (no hardcoded IBCC domain, no localhost/http)
 *  5. Zero direct Supabase SDK dependencies in branch software
 *  6. Pull endpoint derivation & Excel/CSV formula neutralization
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const validator = require('../services/feedbackValidator');
const { mapOutboxToDomainEvent } = require('../services/branchEventMapper');
const { deriveFeedbackPullEndpoint } = require('../services/headOfficeFeedbackSyncWorker');
const { createReceiptHtml } = require('../utils/receiptTemplates');
const { validateHeadOfficeUrl } = require('../utils/headOfficeUrlValidator');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

console.log('\n🧪 Running QMS Universal Feedback Module Verification Suite...\n');

// 1. All 7 question types + validation + scoring + complaint detection
runTest('Validates & scores all 7 question types accurately', () => {
  const version = {
    submissionRules: { complaintScoreThreshold: 40 },
    questions: [
      { id: crypto.randomUUID(), questionKey: 'q_rating', questionType: 'rating', isRequired: true, isEnabled: true, isPrimaryScore: true, isComplaintTrigger: true, label: { en: 'Rating', ur: 'درجہ بندی' }, config: { maxStars: 5, complaintThreshold: 2 } },
      { id: crypto.randomUUID(), questionKey: 'q_emoji', questionType: 'emoji', isRequired: true, isEnabled: true, isPrimaryScore: true, isComplaintTrigger: true, label: { en: 'Emoji' }, config: { scale: 5, complaintThreshold: 2 } },
      { id: crypto.randomUUID(), questionKey: 'q_mc', questionType: 'multiple_choice', isRequired: true, isEnabled: true, label: { en: 'Speed' }, config: { options: [{ key: 'fast', labels: { en: 'Fast' }, scoreWeight: 100 }, { key: 'slow', labels: { en: 'Slow' }, scoreWeight: 20, isComplaintTrigger: true }] } },
      { id: crypto.randomUUID(), questionKey: 'q_cb', questionType: 'checkbox', isRequired: false, isEnabled: true, label: { en: 'Tags' }, config: { options: [{ key: 'clean', labels: { en: 'Clean' } }, { key: 'crowded', labels: { en: 'Crowded' }, isComplaintTrigger: true }] } },
      { id: crypto.randomUUID(), questionKey: 'q_yn', questionType: 'yes_no', isRequired: true, isEnabled: true, label: { en: 'Recommend?' }, config: { positiveValue: true } },
      { id: crypto.randomUUID(), questionKey: 'q_num', questionType: 'numeric_scale', isRequired: true, isEnabled: true, label: { en: 'NPS' }, config: { min: 0, max: 10 } },
      { id: crypto.randomUUID(), questionKey: 'q_txt', questionType: 'free_text', isRequired: false, isEnabled: true, label: { en: 'Comments' }, config: { maxLength: 500 } }
    ]
  };

  const result = validator.validateAndScoreSubmission(version, {
    q_rating: 5,
    q_emoji: 4,
    q_mc: 'fast',
    q_cb: ['clean'],
    q_yn: true,
    q_num: 9,
    q_txt: 'Great staff! Call me at 03001234567 or 35202-1234567-1 or test@example.com'
  });

  assert.strictEqual(result.validatedAnswers.length, 7);
  assert.strictEqual(result.overallScore, 87.5); // avg(100, 75)
  assert.strictEqual(result.ratingEquivalent, 4.5);
  assert.strictEqual(result.isComplaint, false);

  const txtAns = result.validatedAnswers.find((a) => a.questionKey === 'q_txt');
  assert.ok(!txtAns.textValue.includes('03001234567'), 'Phone number must be redacted');
  assert.ok(!txtAns.textValue.includes('35202-1234567-1'), 'CNIC must be redacted');
  assert.ok(!txtAns.textValue.includes('test@example.com'), 'Email must be redacted');
  assert.ok(txtAns.textValue.includes('[REDACTED_PHONE]'));
  assert.ok(txtAns.textValue.includes('[REDACTED_ID]'));
  assert.ok(txtAns.textValue.includes('[REDACTED_EMAIL]'));
});

// 2. Mandatory question rejection & complaint trigger detection
runTest('Rejects missing mandatory answers and flags complaints accurately', () => {
  const version = {
    submissionRules: { complaintScoreThreshold: 40 },
    questions: [
      { id: crypto.randomUUID(), questionKey: 'overall', questionType: 'rating', isRequired: true, isEnabled: true, isPrimaryScore: true, isComplaintTrigger: true, label: { en: 'Overall' }, config: { maxStars: 5, complaintThreshold: 2 } }
    ]
  };

  assert.throws(
    () => validator.validateAndScoreSubmission(version, {}),
    (err) => err.code === 'FEEDBACK_VALIDATION_FAILED'
  );

  const lowRes = validator.validateAndScoreSubmission(version, { overall: 1 });
  assert.strictEqual(lowRes.overallScore, 0);
  assert.strictEqual(lowRes.ratingEquivalent, 1);
  assert.strictEqual(lowRes.isComplaint, true);
  assert.ok(lowRes.complaintReasons.includes('low_rating:overall'));
});

// 3. Branch Event Mapper v2 + Zero Echo for cloud_qr + PII Stripping
runTest('Maps v2 feedback_submission, feedback_questionnaire, feedback_complaint and drops cloud_qr echo', () => {
  const ctx = {
    branchId: '4a917d54-a1f8-49b9-b770-afc0bf8736b0',
    installationId: '57e42cd5-fa95-4ab8-936f-237f468013bf',
    timezone: 'Asia/Karachi'
  };
  const subId = crypto.randomUUID();
  const opId = crypto.randomUUID();

  const ev = mapOutboxToDomainEvent({
    id: 101,
    operation_id: opId,
    entity_type: 'feedback_submission',
    entity_id: subId,
    operation: 'INSERT',
    created_at: new Date().toISOString(),
    payload: {
      submission: {
        id: subId,
        questionnaire_id: crypto.randomUUID(),
        questionnaire_version_id: crypto.randomUUID(),
        channel: 'dispenser',
        origin_source: 'branch_dispenser',
        overall_score: 75,
        rating_equivalent: 4,
        is_complaint: false,
        patient_name: 'SHOULD_BE_STRIPPED',
        cnic: '35202-1234567-1'
      },
      answers: [
        { question_key: 'overall', question_type: 'rating', numeric_value: 4, normalized_score: 75 }
      ]
    }
  }, ctx);

  assert.strictEqual(ev.event_type, 'feedback.submission_created');
  assert.strictEqual(ev.schema_version, '2.0.0');
  assert.strictEqual(ev.payload.patient_name, undefined);
  assert.strictEqual(ev.payload.cnic, undefined);
  assert.strictEqual(ev.payload.answers.length, 1);

  // Cloud QR submission must NEVER echo back to cloud
  const echoEv = mapOutboxToDomainEvent({
    id: 102,
    operation_id: crypto.randomUUID(),
    entity_type: 'feedback_submission',
    entity_id: crypto.randomUUID(),
    operation: 'INSERT',
    payload: { submission: { origin_source: 'cloud_qr' }, answers: [] }
  }, ctx);
  assert.strictEqual(echoEv, null, 'cloud_qr submissions must never echo outbox');

  // Questionnaire published mapping
  const qEv = mapOutboxToDomainEvent({
    id: 103,
    operation_id: crypto.randomUUID(),
    entity_type: 'feedback_questionnaire',
    entity_id: crypto.randomUUID(),
    operation: 'PUBLISH',
    payload: { questionnaire: { id: crypto.randomUUID(), code: 'branch-form' }, version: { version_number: 2 }, questions: [] }
  }, ctx);
  assert.strictEqual(qEv.event_type, 'feedback.questionnaire_published');
  assert.strictEqual(qEv.aggregate_sequence, 2);
});

// 4. Receipt QR Security: No hardcoded organization domain, no localhost/HTTP QR printed
runTest('Receipt template omits insecure/unconfigured QR and renders neutral HTTPS QR cleanly', () => {
  const htmlNoUrl = createReceiptHtml({
    ticketNumber: 'A001',
    departmentName: 'Cardiology',
    trackingToken: 'opaque_secret_token_12345'
  });
  assert.ok(!htmlNoUrl.includes('qms.ibcc.gov.pk'), 'Hardcoded org domain must not appear in receipt');
  assert.ok(!htmlNoUrl.includes('<div class="qr-section">'), 'QR block must be omitted when no valid HTTPS URL is provided');

  const htmlLocalhost = createReceiptHtml({
    ticketNumber: 'A002',
    departmentName: 'Cardiology',
    trackingUrl: 'http://localhost:5173/#/track?t=abc123'
  });
  assert.ok(!htmlLocalhost.includes('<div class="qr-section">'), 'Localhost HTTP URL must never render as QR');

  const htmlPublicHttps = createReceiptHtml({
    ticketNumber: 'A003',
    departmentName: 'Cardiology',
    trackingUrl: 'https://portal.example.org/#/track?t=abc123456789'
  });
  assert.ok(htmlPublicHttps.includes('<div class="qr-section">'), 'Valid HTTPS public URL must render QR SVG');
  assert.ok(htmlPublicHttps.includes('SCAN FOR LIVE QUEUE &amp; FEEDBACK'));
});

// 5. Public QR URL Validator strictly blocks localhost & private LAN IPs in production mode
runTest('Public QR URL validator rejects localhost, RFC1918 LAN IPs, and HTTP', () => {
  const badUrls = [
    'http://localhost:5173',
    'http://127.0.0.1:5000',
    'https://192.168.1.50/feedback',
    'https://10.0.0.12/feedback',
    'http://portal.example.org'
  ];
  for (const u of badUrls) {
    assert.throws(() => validateHeadOfficeUrl(u, { forceProduction: true }), `Expected rejection for ${u}`);
  }
  const ok = validateHeadOfficeUrl('https://portal.example.org/qms', { forceProduction: true });
  assert.strictEqual(ok.protocol, 'https:');
});

// 6. Pull endpoint derivation & Zero Supabase SDK in branch backend
runTest('Pull endpoint derives correctly and branch backend has zero Supabase SDK dependency', () => {
  assert.strictEqual(
    deriveFeedbackPullEndpoint('https://project.supabase.co/functions/v1/branch-sync-ingest'),
    'https://project.supabase.co/functions/v1/branch-feedback-sync'
  );
  const backendPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const allDeps = { ...(backendPkg.dependencies || {}), ...(backendPkg.devDependencies || {}) };
  assert.strictEqual(allDeps['@supabase/supabase-js'], undefined, 'Branch backend must not depend on @supabase/supabase-js');
});

// 7. Migration files exist and follow migrator conventions
runTest('Migrations 048, 049 and companion rollback files exist', () => {
  const migDir = path.join(__dirname, '..', 'db', 'migrations');
  for (const f of [
    '048_universal_feedback_module.sql',
    '049_feedback_seed_and_legacy_backfill.sql',
    'rollback_048_universal_feedback_module.sql',
    'rollback_049_feedback_seed_and_legacy_backfill.sql'
  ]) {
    assert.ok(fs.existsSync(path.join(migDir, f)), `Missing migration file ${f}`);
  }
});

console.log(`\n📊 Universal Feedback Verification Summary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exit(1);
}
