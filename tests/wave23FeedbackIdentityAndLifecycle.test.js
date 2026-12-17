'use strict';

/**
 * ============================================================================
 * QMS Universal — Wave 2.3 Feedback Submission Identity & Complaint Lifecycle
 * ============================================================================
 *
 * Verifies:
 *  1. `branchEventMapper.js` emits `idempotency_key` alongside `submission_id`
 *     in `feedback.complaint_status_updated` events, preserves aggregate identity
 *     (`aggregate_type = 'feedback_submission'`, `aggregate_id = submission_id`),
 *     redacts PII/secrets in `resolution_notes`, and remains backward compatible
 *     with legacy queued outbox rows containing only `submission_id`.
 *  2. End-to-end real PostgreSQL (`feedbackService.js` + Migration 054 outbox
 *     sequencing):
 *     - Creating a complaint submission with distinct `submission_id` and
 *       `idempotency_key` and updating status `open -> reviewed -> resolved`
 *       produces strictly ordered `sync_outbox` rows (`aggregate_sequence` 1, 2, 3)
 *       sharing canonical aggregate `('feedback_submission', submission_id)`.
 *     - Every complaint outbox row includes both `submission_id` and original
 *       `idempotency_key`.
 *     - Mapped domain events preserve identity, sequencing, and sanitized
 *       comments/answers/resolution notes.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');

const Migrator = require('../backend/db/migrator');
const feedbackService = require('../backend/services/feedbackService');
const {
  mapOutboxToDomainEvent,
  sanitizeDomainEvent
} = require('../backend/services/branchEventMapper');

const ROOT = path.resolve(__dirname, '..');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

const CONTEXT = {
  branchId: '11111111-1111-4111-8111-111111111111',
  installationId: 'a0000001-0000-4000-8000-000000000001',
  timezone: 'Asia/Karachi'
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function main() {
  let tmpDir = null;
  let pgDataDir = null;
  let pool = null;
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

  console.log('\n=============================================================================');
  console.log(' QMS UNIVERSAL — WAVE 2.3 FEEDBACK SUBMISSION IDENTITY & COMPLAINT LIFECYCLE');
  console.log('=============================================================================\n');

  // ---------------------------------------------------------------------------
  // Mapper unit tests (no DB required)
  // ---------------------------------------------------------------------------
  await runTest('1. branchEventMapper emits idempotency_key alongside submission_id and preserves aggregate identity', () => {
    const submissionId = crypto.randomUUID();
    const idempotencyKey = crypto.randomUUID();
    const opId = crypto.randomUUID();
    const resolvedAt = '2026-12-15T15:30:00.000Z';

    const ev = mapOutboxToDomainEvent({
      id: 401,
      operation_id: opId,
      entity_type: 'feedback_complaint',
      entity_id: submissionId,
      operation: 'UPDATE',
      aggregate_sequence: 3,
      created_at: '2026-12-15T15:30:01.000Z',
      payload: {
        submission_id: submissionId,
        idempotency_key: idempotencyKey,
        complaint_status: 'resolved',
        resolution_notes: 'Escalated to supervisor; call 03001234567 CNIC 35202-1234567-1',
        resolved_at: resolvedAt,
        updated_by_username: 'branch_admin',
        patient_name: 'SHOULD_BE_STRIPPED'
      }
    }, CONTEXT);

    assert.strictEqual(ev.event_id, opId);
    assert.strictEqual(ev.aggregate_type, 'feedback_submission');
    assert.strictEqual(ev.aggregate_id, submissionId);
    assert.strictEqual(ev.aggregate_sequence, 3);
    assert.strictEqual(ev.event_type, 'feedback.complaint_status_updated');
    assert.strictEqual(ev.payload.submission_id, submissionId);
    assert.strictEqual(ev.payload.idempotency_key, idempotencyKey);
    assert.strictEqual(ev.payload.complaint_status, 'resolved');
    assert.strictEqual(ev.payload.resolved_at, resolvedAt);
    assert.strictEqual(ev.payload.patient_name, undefined);
    assert.ok(!ev.payload.resolution_notes.includes('03001234567'), 'Phone in resolution_notes must be redacted');
    assert.ok(!ev.payload.resolution_notes.includes('35202-1234567-1'), 'CNIC in resolution_notes must be redacted');
    assert.ok(ev.payload.resolution_notes.includes('[REDACTED_'));
  });

  await runTest('2. branchEventMapper remains backward compatible with legacy queued complaint outbox rows lacking idempotency_key', () => {
    const submissionId = crypto.randomUUID();
    const opId = crypto.randomUUID();

    const ev = mapOutboxToDomainEvent({
      id: 402,
      operation_id: opId,
      entity_type: 'feedback_complaint',
      entity_id: submissionId,
      operation: 'UPDATE',
      aggregate_sequence: 2,
      created_at: '2026-12-15T15:35:00.000Z',
      payload: {
        submission_id: submissionId,
        complaint_status: 'reviewed',
        resolution_notes: 'Legacy queued event without idempotency_key'
      }
    }, CONTEXT);

    assert.strictEqual(ev.aggregate_type, 'feedback_submission');
    assert.strictEqual(ev.aggregate_id, submissionId);
    assert.strictEqual(ev.aggregate_sequence, 2);
    assert.strictEqual(ev.event_type, 'feedback.complaint_status_updated');
    assert.strictEqual(ev.payload.submission_id, submissionId);
    assert.strictEqual(ev.payload.idempotency_key, undefined, 'Legacy event must omit idempotency_key cleanly');
    assert.strictEqual(ev.payload.complaint_status, 'reviewed');
    assert.strictEqual(ev.payload.resolution_notes, 'Legacy queued event without idempotency_key');
  });

  await runTest('3. sanitizeDomainEvent redacts PII and secrets inside complaint resolution_notes directly', () => {
    const subId = crypto.randomUUID();
    const rawEvent = {
      event_id: crypto.randomUUID(),
      branch_id: CONTEXT.branchId,
      installation_id: CONTEXT.installationId,
      aggregate_type: 'feedback_submission',
      aggregate_id: subId,
      aggregate_sequence: 4,
      event_type: 'feedback.complaint_status_updated',
      payload: {
        submission_id: subId,
        idempotency_key: crypto.randomUUID(),
        complaint_status: 'resolved',
        resolution_notes: 'Contacted admin@example.com using Bearer superSecretToken123456',
        access_token: 'strip-me'
      }
    };

    const sanitized = sanitizeDomainEvent(rawEvent);
    assert.strictEqual(sanitized.payload.access_token, undefined);
    assert.ok(!sanitized.payload.resolution_notes.includes('admin@example.com'));
    assert.ok(!sanitized.payload.resolution_notes.includes('superSecretToken123456'));
    assert.ok(sanitized.payload.resolution_notes.includes('[REDACTED_'));
  });

  // ---------------------------------------------------------------------------
  // Real PostgreSQL transactional outbox & Migration 054 sequencing tests
  // ---------------------------------------------------------------------------
  try {
    const port = await getFreePort();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-w23-fb-pg-'));
    pgDataDir = path.join(tmpDir, 'pgdata');
    const logFile = path.join(tmpDir, 'pg.log');

    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], {
      stdio: 'pipe',
      windowsHide: true
    });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', logFile, '-o', `-p ${port} -k "${tmpDir}" -h 127.0.0.1`, 'start'], {
      stdio: 'ignore',
      windowsHide: true
    });
    execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', 'CREATE DATABASE qms_w23_test;'], {
      stdio: 'pipe',
      windowsHide: true
    });

    pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'qms_w23_test' });
    const migrator = new Migrator(pool);
    const migRes = await migrator.migrate();
    assert.strictEqual(migRes.errors.length, 0, `Migration errors: ${JSON.stringify(migRes.errors)}`);

    await runTest('4. Real PG feedbackService.submitFeedbackSubmission + updateComplaintStatus (open -> reviewed -> resolved) emits ordered outbox events with matching submission_id & idempotency_key', async () => {
      const form = await feedbackService.createBranchQuestionnaire({
        code: 'w23-complaint-form',
        title: { en: 'Wave 2.3 Service Feedback' },
        isDefault: true,
        publishImmediately: true,
        questions: [
          {
            questionKey: 'overall',
            questionType: 'rating',
            displayOrder: 1,
            isRequired: true,
            isPrimaryScore: true,
            isComplaintTrigger: true,
            label: { en: 'Overall Rating' },
            config: { maxRating: 5, complaintBelowOrEqual: 2 }
          },
          {
            questionKey: 'remarks',
            questionType: 'free_text',
            displayOrder: 2,
            isRequired: false,
            label: { en: 'Remarks' },
            config: { maxLength: 500 }
          }
        ]
      }, { username: 'admin' }, pool);

      const clientIdempotencyKey = crypto.randomUUID();
      const created = await feedbackService.submitFeedbackSubmission({
        questionnaireId: form.id,
        questionnaireVersionId: form.activeVersion.id,
        channel: 'dispenser',
        idempotencyKey: clientIdempotencyKey,
        answers: {
          overall: 1,
          remarks: 'Counter wait was very long; phone 03001234567'
        }
      }, pool);

      assert.strictEqual(created.replayed, false);
      assert.strictEqual(created.isComplaint, true);
      assert.strictEqual(created.idempotencyKey, clientIdempotencyKey);
      assert.notStrictEqual(created.submissionId, clientIdempotencyKey, 'submission_id and idempotency_key must be distinct UUIDs');

      // Transition open -> reviewed -> resolved
      const reviewedRow = await feedbackService.updateComplaintStatus(
        created.submissionId,
        {
          complaintStatus: 'reviewed',
          resolutionNotes: 'Floor supervisor investigating queue delay'
        },
        { username: 'supervisor_a' },
        pool
      );
      assert.strictEqual(reviewedRow.complaint_status, 'reviewed');
      assert.strictEqual(reviewedRow.idempotency_key, clientIdempotencyKey);

      const resolvedRow = await feedbackService.updateComplaintStatus(
        created.submissionId,
        {
          complaintStatus: 'resolved',
          resolutionNotes: 'Resolved with extra counter opened; callback 03219876543 removed'
        },
        { username: 'admin_b' },
        pool
      );
      assert.strictEqual(resolvedRow.complaint_status, 'resolved');
      assert.ok(resolvedRow.resolved_at, 'resolved_at must be populated on resolved transition');
      assert.ok(!resolvedRow.resolution_notes.includes('03219876543'), 'PII in resolution_notes must be redacted');

      // Inspect exact sync_outbox rows for this submission
      const { rows: outboxRows } = await pool.query(
        `SELECT id, operation_id, entity_type, entity_id, operation, aggregate_sequence, payload, created_at
         FROM sync_outbox
         WHERE entity_id = $1
         ORDER BY id ASC`,
        [created.submissionId]
      );

      assert.strictEqual(outboxRows.length, 3, 'Expected 1 submission_created + 2 complaint_status_updated outbox rows');
      assert.strictEqual(outboxRows[0].entity_type, 'feedback_submission');
      assert.strictEqual(outboxRows[1].entity_type, 'feedback_complaint');
      assert.strictEqual(outboxRows[2].entity_type, 'feedback_complaint');

      // Strictly increasing per-aggregate sequence under canonical aggregate 'feedback_submission'
      assert.strictEqual(Number(outboxRows[0].aggregate_sequence), 1);
      assert.strictEqual(Number(outboxRows[1].aggregate_sequence), 2);
      assert.strictEqual(Number(outboxRows[2].aggregate_sequence), 3);

      // Verify durable sequence table matches
      const { rows: seqRows } = await pool.query(
        `SELECT last_sequence FROM sync_aggregate_sequences
         WHERE aggregate_type = 'feedback_submission' AND aggregate_id = $1`,
        [created.submissionId]
      );
      assert.strictEqual(Number(seqRows[0].last_sequence), 3);

      // Verify raw outbox payloads carry original idempotency_key alongside submission_id
      assert.strictEqual(outboxRows[1].payload.submission_id, created.submissionId);
      assert.strictEqual(outboxRows[1].payload.idempotency_key, clientIdempotencyKey);
      assert.strictEqual(outboxRows[2].payload.submission_id, created.submissionId);
      assert.strictEqual(outboxRows[2].payload.idempotency_key, clientIdempotencyKey);

      // Map all 3 outbox rows through branchEventMapper.js
      const mapped = outboxRows.map((row) => mapOutboxToDomainEvent(row, CONTEXT));
      assert.strictEqual(mapped[0].event_type, 'feedback.submission_created');
      assert.strictEqual(mapped[1].event_type, 'feedback.complaint_status_updated');
      assert.strictEqual(mapped[2].event_type, 'feedback.complaint_status_updated');

      for (let i = 0; i < mapped.length; i++) {
        assert.strictEqual(mapped[i].aggregate_type, 'feedback_submission');
        assert.strictEqual(mapped[i].aggregate_id, created.submissionId);
        assert.strictEqual(mapped[i].aggregate_sequence, i + 1);
        assert.strictEqual(mapped[i].payload.submission_id, created.submissionId);
        assert.strictEqual(mapped[i].payload.idempotency_key, clientIdempotencyKey);
      }

      assert.strictEqual(mapped[0].payload.complaint_status, 'open');
      assert.strictEqual(mapped[1].payload.complaint_status, 'reviewed');
      assert.strictEqual(mapped[2].payload.complaint_status, 'resolved');
      assert.ok(mapped[2].payload.resolved_at);
      assert.ok(!mapped[2].payload.resolution_notes.includes('03219876543'));
    });
  } finally {
    if (pool) await pool.end().catch(() => {});
    if (pgDataDir) {
      try {
        execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe', windowsHide: true });
      } catch (_) {}
    }
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
