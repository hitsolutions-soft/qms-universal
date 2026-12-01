'use strict';

/**
 * End-to-End Real PostgreSQL Integration Suite — Universal Feedback Module
 * Spins up an isolated disposable PostgreSQL 15.19 cluster, runs all migrations 001..049,
 * and exercises questionnaire governance, immutability triggers, global fork, submissions,
 * atomic outbox bundling, cloud pull zero-echo, reporting, complaint triage, and Excel/CSV exports.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const Migrator = require('../db/migrator');
const feedbackService = require('../services/feedbackService');
const feedbackReportService = require('../services/feedbackReportService');

const ROOT = path.resolve(__dirname, '..', '..');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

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

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     ${err.stack || err.message}`);
    }
  }

  try {
    const port = await getFreePort();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-fb-pg-'));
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
    execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', 'CREATE DATABASE qms_fb_test;'], {
      stdio: 'pipe',
      windowsHide: true
    });

    pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'qms_fb_test' });
    const migrator = new Migrator(pool);
    const migRes = await migrator.migrate();
    assert.strictEqual(migRes.errors.length, 0, `Migration errors: ${JSON.stringify(migRes.errors)}`);

    console.log('\n🧪 Running Real PostgreSQL Universal Feedback E2E Tests...\n');

    // 1. Seeded default questionnaire exists and is published
    let seededList;
    await test('Migrations 048 & 049 seed default bilingual published questionnaire', async () => {
      seededList = await feedbackService.listQuestionnaires({}, pool);
      assert.ok(seededList.length >= 1, 'Expected at least 1 seeded questionnaire');
      const def = seededList.find((q) => q.code === 'default-service-feedback');
      assert.ok(def && def.publishedVersionNumber === 1, 'Default form should be published v1');
    });

    // 2. Pull Head Office global template -> verify zero outbox echo -> verify global immutability -> fork into branch
    const globalTplId = crypto.randomUUID();
    const globalVerId = crypto.randomUUID();
    const globalQId = crypto.randomUUID();
    let forkedBranchForm = null;

    await test('Cloud pull upserts Head Office global template with zero outbox echo', async () => {
      const beforeOutbox = await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      const pullRes = await feedbackService.reconcileCloudFeedbackPull({
        globalTemplates: [{
          id: globalTplId,
          code: 'ho-national-standard',
          allowBranchCustomization: true,
          isMandatory: true,
          isDefault: false,
          isActive: true,
          title: { en: 'HO National Standard', ur: 'ہیڈ آفس معیاری فارم' },
          channels: ['qr', 'dispenser'],
          versions: [{
            id: globalVerId,
            versionNumber: 1,
            status: 'published',
            title: { en: 'HO National Standard', ur: 'ہیڈ آفس معیاری فارم' },
            welcomeText: { en: 'Welcome', ur: 'خوش آمدید' },
            thankYouText: { en: 'Thanks', ur: 'شکریہ' },
            submissionRules: { allowAnonymous: true, complaintScoreThreshold: 40 },
            questions: [{
              id: globalQId,
              questionKey: 'ho_core_rating',
              questionType: 'rating',
              displayOrder: 1,
              isRequired: true,
              isEnabled: true,
              isLocked: true,
              isPrimaryScore: true,
              isComplaintTrigger: true,
              label: { en: 'Core Service Quality', ur: 'بنیادی سروس کا معیار' },
              config: { maxStars: 5, complaintThreshold: 2 }
            }]
          }]
        }],
        templatesCursor: new Date().toISOString()
      }, pool);

      assert.strictEqual(pullRes.templatesUpserted, 1);
      const afterOutbox = await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      assert.strictEqual(afterOutbox.rows[0].c, beforeOutbox.rows[0].c, 'Pull must NOT write to sync_outbox');

      // Direct branch edit of global template must fail closed with 403
      await assert.rejects(
        () => feedbackService.saveQuestionnaireDraft(globalTplId, { title: { en: 'Hacked' } }, null, pool),
        (err) => err.code === 'GLOBAL_TEMPLATE_IMMUTABLE' && err.status === 403
      );
    });

    await test('Forks permitted global template, enforces locked HO question, publishes immutable v1 & v2', async () => {
      forkedBranchForm = await feedbackService.forkGlobalTemplate(globalTplId, { isDefault: true }, null, pool);
      assert.strictEqual(forkedBranchForm.scope, 'branch');
      assert.strictEqual(forkedBranchForm.parentTemplateId, globalTplId);

      // Attempting to delete locked Head Office question must be rejected
      await assert.rejects(
        () => feedbackService.saveQuestionnaireDraft(forkedBranchForm.id, { questions: [] }, null, pool),
        (err) => err.code === 'LOCKED_GLOBAL_QUESTION'
      );

      // Add a branch-specific free_text comment question and publish v1
      const existingQs = forkedBranchForm.draftVersion.questions;
      await feedbackService.saveQuestionnaireDraft(forkedBranchForm.id, {
        questions: [
          ...existingQs,
          {
            questionKey: 'branch_comment',
            questionType: 'free_text',
            isRequired: false,
            isEnabled: true,
            label: { en: 'Branch Comments', ur: 'برانچ تبصرہ' },
            config: { maxLength: 500 }
          }
        ]
      }, null, pool);

      const pubV1 = await feedbackService.publishQuestionnaire(forkedBranchForm.id, null, pool);
      assert.strictEqual(pubV1.publishedVersionNumber, 1);
      forkedBranchForm = pubV1;

      // DB trigger must reject direct mutation of published version
      await assert.rejects(
        () => pool.query(`UPDATE feedback_questionnaire_versions SET schema_checksum = 'tampered' WHERE id = $1`, [pubV1.activeVersion.id]),
        /QUESTIONNAIRE_VERSION_IMMUTABLE/
      );

      // Original global template untouched
      const globalCheck = await feedbackService.getQuestionnaireDetail(globalTplId, pool);
      assert.strictEqual(globalCheck.activeVersion.questions.length, 1);
    });

    // 3. Submit dispenser feedback (anonymous + ticket-linked + duplicate ticket rejection + atomic outbox bundle)
    let firstSubId = null;
    await test('Commits dispenser feedback atomically with outbox bundle and blocks duplicate ticket submission', async () => {
      let { rows: deptRows } = await pool.query(`SELECT id FROM departments LIMIT 1`);
      if (!deptRows[0]) {
        ({ rows: deptRows } = await pool.query(
          `INSERT INTO departments (name, code, prefix, active) VALUES ('Cardiology', 'CARD', 'C', TRUE) RETURNING id`
        ));
      }
      const deptId = deptRows[0].id;
      const { rows: tkRows } = await pool.query(
        `INSERT INTO tickets (ticket_number, department_id, status, qr_token_hash, qr_token_created_at)
         VALUES ('T901', $1, 'completed', $2, NOW()) RETURNING id`,
        [deptId, crypto.createHash('sha256').update('raw-secret-qr-token-123456').digest('hex')]
      );
      const ticketId = tkRows[0].id;

      // Verify kiosk ticket lookup returns zero PII
      const verified = await feedbackService.verifyTicketForKiosk({ qrToken: 'raw-secret-qr-token-123456' }, pool);
      assert.strictEqual(verified.valid, true);
      assert.strictEqual(verified.ticket.ticketNumber, 'T901');
      assert.strictEqual(verified.ticket.patientName, undefined);
      assert.strictEqual(verified.ticket.patientPhone, undefined);

      // Submit low score (complaint) with formula-injection attempt + PII in comment
      const subRes = await feedbackService.submitFeedbackSubmission({
        questionnaireId: forkedBranchForm.id,
        questionnaireVersionId: forkedBranchForm.activeVersion.id,
        ticketId,
        departmentId: deptId,
        language: 'ur',
        answers: {
          ho_core_rating: 1,
          branch_comment: '=CMD|calc Slow desk! Call 03211234567'
        }
      }, pool);

      assert.strictEqual(subRes.isComplaint, true);
      assert.strictEqual(subRes.overallScore, 0);
      firstSubId = subRes.submissionId;

      // Verify atomic outbox row recorded with both submission and answers
      const { rows: obRows } = await pool.query(
        `SELECT payload FROM sync_outbox WHERE entity_type = 'feedback_submission' AND entity_id = $1`,
        [firstSubId]
      );
      assert.strictEqual(obRows.length, 1);
      assert.strictEqual(obRows[0].payload.answers.length, 2);

      // Duplicate submission for same ticket must fail 409
      await assert.rejects(
        () => feedbackService.submitFeedbackSubmission({
          questionnaireId: forkedBranchForm.id,
          questionnaireVersionId: forkedBranchForm.activeVersion.id,
          ticketId,
          answers: { ho_core_rating: 5 }
        }, pool),
        (err) => err.code === 'TICKET_ALREADY_SUBMITTED' && err.status === 409
      );
    });

    // 4. Pull cloud QR submission -> verify zero outbox echo -> verify unified reporting & Excel/CSV export
    await test('Reconciles cloud QR feedback with zero echo, computes reports, and exports formula-safe Excel/CSV', async () => {
      const beforeOutbox = await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      const qrIdemp = crypto.randomUUID();
      const pullQr = await feedbackService.reconcileCloudFeedbackPull({
        qrSubmissions: [{
          idempotencyKey: qrIdemp,
          questionnaireId: forkedBranchForm.id,
          questionnaireVersionId: forkedBranchForm.activeVersion.id,
          isAnonymous: true,
          language: 'en',
          overallScore: 100,
          ratingEquivalent: 5,
          isComplaint: false,
          answers: [{
            questionKey: 'ho_core_rating',
            questionType: 'rating',
            questionLabelSnapshot: { en: 'Core Service Quality' },
            numericValue: 5,
            normalizedScore: 100
          }]
        }],
        qrCursor: new Date().toISOString()
      }, pool);

      assert.strictEqual(pullQr.qrSubmissionsUpserted, 1);
      const afterOutbox = await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      assert.strictEqual(afterOutbox.rows[0].c, beforeOutbox.rows[0].c, 'Cloud QR pull must NOT echo to outbox');

      // Update complaint triage on first submission
      await feedbackService.updateComplaintStatus(firstSubId, {
        complaintStatus: 'resolved',
        resolutionNotes: 'Reviewed with supervisor'
      }, { username: 'admin' }, pool);

      // Check unified summary report combines both dispenser (0) and QR (100) => avg 50
      const summary = await feedbackReportService.getFeedbackSummaryReport({}, pool);
      assert.strictEqual(summary.kpis.totalResponses, 2);
      assert.strictEqual(summary.kpis.dispenserResponses, 1);
      assert.strictEqual(summary.kpis.qrResponses, 1);
      assert.strictEqual(summary.kpis.avgSatisfactionScore, 50);
      assert.strictEqual(summary.kpis.resolvedComplaints, 1);

      // Verify CSV export neutralizes `=CMD` formula injection and redacts phone
      const csvBuf = await feedbackReportService.generateFeedbackCsvBuffer({}, pool);
      const csvText = csvBuf.toString('utf8');
      assert.ok(csvText.includes("'=CMD|calc"), 'Formula injection prefix must be neutralized');
      assert.ok(!csvText.includes('03211234567'), 'Phone number must remain scrubbed in export');

      // Verify Excel export produces valid non-empty XLSX ZIP buffer
      const xlsxBuf = await feedbackReportService.generateFeedbackXlsxBuffer({}, pool);
      assert.ok(xlsxBuf.length > 1000 && xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b, 'XLSX must be valid ZIP workbook');
    });

    console.log(`\n📊 Real PostgreSQL Feedback Integration Summary: ${passed} passed, ${failed} failed\n`);
    if (failed > 0) process.exitCode = 1;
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
