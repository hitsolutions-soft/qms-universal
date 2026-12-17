'use strict';

/**
 * ============================================================================
 * QMS Universal — Focused UI & Functional Improvements Regression Suite
 * ============================================================================
 *
 * Isolated disposable PostgreSQL + ephemeral Express server + temp DPAPI vault.
 * Zero mutation to dev/prod databases or ProgramData.
 *
 * Covers:
 *  A. Feedback (Dispenser-only access, sidebar removal, anonymous, valid/invalid
 *     optional ticket number, configurable bilingual questions, offline persistence,
 *     existing records preserved, settings & reports integration).
 *  B. Head Office Connection (valid activation, invalid activation code, untrusted
 *     portal & arbitrary Supabase host rejection, allowlisted Supabase ref acceptance,
 *     reconnection after temporary internet loss, pending outbox & local data
 *     preserved after disconnect, zero credentials exposed).
 *  C. Ticket Sequencing & Admin UI (automatic branch-local midnight rollover across
 *     multiple timezones, configured initial_sequence, concurrent multi-dispenser
 *     rollover with zero duplicates, restart idempotency around midnight, offline
 *     rollover, manual reset authorization & confirmation, existing tickets & history
 *     untouched, consolidated single "Ticket Sequence" Admin header control).
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { startIsolatedTestCluster } = require('./helpers/isolatedTestPg');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

function makeHttpRequest(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...headers
    };
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, text: raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createMockPortalGateway() {
  const state = {
    online: true,
    activationCodes: new Map(),
    installations: new Map(),
    ingestedEventIds: new Set(),
    ingestedCount: 0,
    revocations: 0
  };

  const server = http.createServer((req, res) => {
    if (!state.online) {
      // Simulate genuine temporary internet outage (dropped network socket)
      req.socket.destroy();
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      const reply = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'GET' && pathname === '/api/v1/health') {
        return reply(200, { success: true, status: 'ok' });
      }
      if (req.method === 'POST' && pathname === '/functions/v1/branch-activate') {
        const code = String(body.activation_code || '').trim().toUpperCase();
        const entry = state.activationCodes.get(code);
        if (!entry) return reply(401, { success: false, error: 'Invalid activation code.' });
        if (entry.used) return reply(410, { success: false, error: 'Activation code already used.' });
        entry.used = true;
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        const port = server.address().port;
        const ingestEndpoint = entry.overrideIngestEndpoint || `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`;
        state.installations.set(apiKey, { installationId, branchId: entry.branchId, status: 'active' });
        return reply(200, {
          success: true,
          branch_id: entry.branchId,
          branch_code: entry.branchCode,
          branch_name: entry.branchName,
          installation_id: installationId,
          installation_code: body.installation_code || 'branch-main',
          installation_name: body.display_name || 'Branch Server',
          api_key: apiKey,
          ingest_endpoint: ingestEndpoint,
          registered_at: new Date().toISOString()
        });
      }
      if (req.method === 'POST' && pathname === '/functions/v1/branch-sync-ingest') {
        const key = String(req.headers['x-branch-key'] || '').trim();
        const inst = state.installations.get(key);
        if (!inst) return reply(401, { error: 'Invalid installation credentials.' });
        const events = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : []);
        const accepted = [];
        for (const ev of events) {
          const eid = ev.event_id || ev.operation_id;
          if (eid) {
            if (!state.ingestedEventIds.has(eid)) {
              state.ingestedEventIds.add(eid);
              state.ingestedCount += 1;
            }
            accepted.push(eid);
          }
        }
        return reply(200, {
          success: true,
          installation_id: inst.installationId,
          branch_id: inst.branchId,
          accepted_ids: accepted,
          rejected_ids: [],
          server_time: new Date().toISOString()
        });
      }
      if (req.method === 'POST' && pathname === '/functions/v1/branch-revoke') {
        state.revocations += 1;
        return reply(200, { success: true });
      }
      return reply(404, { success: false, error: 'Not found' });
    });
  });

  return {
    state,
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    stop: () => new Promise((resolve) => server.close(resolve))
  };
}

async function main() {
  console.log('\n========================================================================');
  console.log('  QMS UNIVERSAL — FOCUSED IMPROVEMENTS REGRESSION SUITE');
  console.log('========================================================================\n');

  const savedEnv = { ...process.env };
  const cluster = await startIsolatedTestCluster({ prefix: 'qms-focused-imp-', dbName: 'qms_focused_test' });
  const gateway = createMockPortalGateway();
  let appServer = null;
  let pool = null;

  try {
    const gatewayPort = await gateway.start();
    const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;

    process.env.NODE_ENV = 'test';
    process.env.QMS_DEV = '1';
    process.env.QMS_LAHORE_DEV = '1';
    process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
    process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';

    pool = new Pool(cluster.appCfg);
    const localPgPool = require('../backend/config/localPgPool');
    localPgPool._pool = pool;
    localPgPool._state = localPgPool.PG_STATES.CONNECTED;

    const dal = require('../backend/config/dal');
    const branchVault = require('../backend/services/branchVault');
    const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
    const headOfficeUrlValidator = require('../backend/utils/headOfficeUrlValidator');
    const branchTimezone = require('../backend/utils/branchTimezone');
    const jwtSecretService = require('../backend/services/jwtSecretService');

    branchVault.resetCache();
    headOfficeSyncPublisher.setPool(pool);

    // Seed users (admin, operator, dispenser)
    const adminUser = await dal.createUser({
      username: 'focused_admin',
      password: 'hashed_password',
      role: 'admin',
      permissions: { canGenerateTickets: true, canCallTokens: true, canManageCounters: true, canViewReports: true },
      isActive: true
    });
    const operatorUser = await dal.createUser({
      username: 'focused_operator',
      password: 'hashed_password',
      role: 'counter',
      permissions: { canCallTokens: true },
      isActive: true
    });

    const signJwt = (u) => jwt.sign(
      { userId: u.id, id: u.id, username: u.username, role: u.role, tokenVersion: u.token_version || 1 },
      jwtSecretService.getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const adminAuth = { Authorization: `Bearer ${signJwt(adminUser)}` };
    const operatorAuth = { Authorization: `Bearer ${signJwt(operatorUser)}` };

    // Mount real Express routes
    const app = express();
    app.use(express.json());
    app.use('/api/dispensers', require('../backend/routes/dispensers'));
    app.use('/api/tickets', require('../backend/routes/tickets'));
    app.use('/api/feedback', require('../backend/routes/feedback'));
    app.use('/api/settings/head-office', require('../backend/routes/headOffice'));
    app.use('/api/pending-queue', require('../backend/routes/pendingQueue'));

    const appPort = await new Promise((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => resolve(appServer.address().port));
    });

    // Seed two departments & two dispensers (1 ticket mode, 1 feedback mode)
    const deptA = await dal.createDepartment({ name: 'General Services', code: 'GEN', prefix: 'G', active: true });
    const deptB = await dal.createDepartment({ name: 'Priority Desk', code: 'PRI', prefix: 'P', active: true });
    await pool.query('UPDATE departments SET initial_sequence = 100 WHERE id = $1', [deptB.id]);

    const disp1Res = await makeHttpRequest(appPort, 'POST', '/api/dispensers', adminAuth, {
      dispenserId: 'DISP-T1',
      name: 'Main Lobby Dispenser 1',
      location: 'Main Entrance',
      deviceMode: 'ticket',
      departments: [deptA.id, deptB.id]
    });
    assert.strictEqual(disp1Res.status, 201);
    const disp1 = disp1Res.body.dispenser;

    const disp2Res = await makeHttpRequest(appPort, 'POST', '/api/dispensers', adminAuth, {
      dispenserId: 'DISP-T2',
      name: 'West Wing Dispenser 2',
      location: 'West Wing',
      deviceMode: 'ticket',
      departments: [deptA.id, deptB.id]
    });
    assert.strictEqual(disp2Res.status, 201);
    const disp2 = disp2Res.body.dispenser;

    const fbDispRes = await makeHttpRequest(appPort, 'POST', '/api/dispensers', adminAuth, {
      dispenserId: 'DISP-FB1',
      name: 'Exit Feedback Dispenser',
      location: 'Exit Lobby',
      deviceMode: 'feedback',
      departments: [deptA.id, deptB.id]
    });
    assert.strictEqual(fbDispRes.status, 201);
    const fbDisp = fbDispRes.body.dispenser;

    // ========================================================================
    // SECTION A: FEEDBACK REGRESSION TESTS
    // ========================================================================
    console.log('── Section A: Feedback Removal, Dispenser Mode & Offline Persistence ──');

    await runTest('A1: Separate Feedback sidebar entry removed, integrated in Settings & Reports, tablet feedback station route uses FeedbackDispenser', () => {
      const adminSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/AdminDashboard.js'), 'utf8');
      const appSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/App.js'), 'utf8');
      const navSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/settings/SettingsNavigation.js'), 'utf8');
      const sysSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/settings/SystemSettings.js'), 'utf8');
      const repSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/ReportsTab.js'), 'utf8');
      const dispSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/TicketDispenser.js'), 'utf8');

      assert.strictEqual(adminSrc.includes("label: 'Feedback'"), false, 'Feedback sidebar nav item must be removed');
      assert.strictEqual(adminSrc.includes('<FeedbackManagement'), false, 'Separate FeedbackManagement page must not render in AdminDashboard');
      assert.ok(appSrc.includes('<FeedbackDispenser mode="station" />'), 'Public tablet feedback station route must render FeedbackDispenser');
      assert.ok(navSrc.includes("key: 'feedback'"), 'Questionnaire config must be integrated in SettingsNavigation');
      assert.ok(sysSrc.includes('FeedbackSettingsTab'), 'SystemSettings must mount FeedbackSettingsTab');
      assert.ok(repSrc.includes('FeedbackDashboard') && repSrc.includes('FeedbackResponsesTable'), 'Feedback reporting must be preserved in ReportsTab');
      assert.ok(dispSrc.includes('btn-dispenser-feedback-mode') && dispSrc.includes('<FeedbackDispenser'), 'Every ticket dispenser must allow switching directly into Feedback mode');
    });

    await runTest('A2: Ticket-mode dispenser & dedicated feedback dispenser both access /api/feedback/kiosk/config offline', async () => {
      // Ensure zero Head Office credentials (completely offline)
      assert.strictEqual(branchVault.hasCredentials(), false);

      const cfgTicketDisp = await makeHttpRequest(appPort, 'GET', `/api/feedback/kiosk/config?dispenserId=${disp1.id}`, adminAuth);
      assert.strictEqual(cfgTicketDisp.status, 200);
      assert.ok(cfgTicketDisp.body.questionnaire && cfgTicketDisp.body.questionnaire.activeVersion, 'Ticket dispenser must load active questionnaire');

      const cfgFbDisp = await makeHttpRequest(appPort, 'GET', `/api/feedback/kiosk/config?dispenserId=${fbDisp.id}`, adminAuth);
      assert.strictEqual(cfgFbDisp.status, 200);
      assert.ok(cfgFbDisp.body.questionnaire && cfgFbDisp.body.questionnaire.activeVersion, 'Feedback dispenser must load active questionnaire');
    });

    let customQ = null;
    await runTest('A3: Configurable bilingual (English & Urdu) questionnaire with rating, multiple_choice, yes_no & comment', async () => {
      const createQ = await makeHttpRequest(appPort, 'POST', '/api/feedback/questionnaires', adminAuth, {
        title: { en: 'Branch Experience Survey', ur: 'برانچ تجربہ سروے' },
        description: { en: 'Rate your visit', ur: 'اپنے تجربے کی درجہ بندی کریں' },
        supportedLanguages: ['en', 'ur'],
        defaultLanguage: 'en',
        isDefault: true,
        channels: ['dispenser'],
        questions: [
          {
            questionKey: 'overall_rating',
            questionType: 'rating',
            isRequired: true,
            isPrimaryScore: true,
            label: { en: 'Overall Rating', ur: 'مجموعی درجہ بندی' },
            config: { maxStars: 5 }
          },
          {
            questionKey: 'visit_reason',
            questionType: 'multiple_choice',
            isRequired: true,
            label: { en: 'Service Type', ur: 'خدمت کی قسم' },
            config: {
              options: [
                { key: 'attestation', labels: { en: 'Document Attestation', ur: 'دستاویزات کی تصدیق' }, score: 100 },
                { key: 'inquiry', labels: { en: 'General Inquiry', ur: 'عمومی معلومات' }, score: 100 }
              ]
            }
          },
          {
            questionKey: 'staff_helpful',
            questionType: 'yes_no',
            isRequired: true,
            label: { en: 'Was staff helpful?', ur: 'کیا عملہ مددگار تھا؟' },
            config: { yesLabel: { en: 'Yes', ur: 'جی ہاں' }, noLabel: { en: 'No', ur: 'نہیں' } }
          },
          {
            questionKey: 'extra_comment',
            questionType: 'free_text',
            isRequired: false,
            label: { en: 'Optional Comments', ur: 'اختیاری تبصرہ' },
            config: { maxLength: 300 }
          }
        ]
      });
      assert.strictEqual(createQ.status, 201, `Create questionnaire failed: ${createQ.text}`);
      const pubQ = await makeHttpRequest(appPort, 'POST', `/api/feedback/questionnaires/${createQ.body.questionnaire.id}/publish`, adminAuth, {});
      assert.strictEqual(pubQ.status, 200, `Publish failed: ${pubQ.text}`);
      customQ = pubQ.body.questionnaire;
      assert.strictEqual(customQ.title.ur, 'برانچ تجربہ سروے');
      assert.strictEqual(customQ.activeVersion.questions.length, 4);
    });

    await runTest('A4: Anonymous offline feedback submission persisted to local PostgreSQL without ticket number', async () => {
      const subRes = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: customQ.id,
        questionnaireVersionId: customQ.activeVersion.id,
        departmentId: deptA.id,
        dispenserId: disp1.id,
        language: 'ur',
        idempotencyKey: crypto.randomUUID(),
        answers: {
          overall_rating: 5,
          visit_reason: 'attestation',
          staff_helpful: true,
          extra_comment: 'بہت عمدہ اور تیز سروس'
        }
      });
      assert.strictEqual(subRes.status, 201, `Anonymous submission failed: ${subRes.text}`);

      const dbRow = await pool.query('SELECT is_anonymous, ticket_id, language, dispenser_id FROM feedback_submissions WHERE id = $1', [subRes.body.submissionId]);
      assert.strictEqual(dbRow.rows.length, 1);
      assert.strictEqual(dbRow.rows[0].is_anonymous, true);
      assert.strictEqual(dbRow.rows[0].ticket_id, null);
      assert.strictEqual(dbRow.rows[0].language, 'ur');
      assert.strictEqual(dbRow.rows[0].dispenser_id, disp1.id);
    });

    await runTest('A5: Optional valid and invalid ticket number verification & persistence against local branch records', async () => {
      // Issue a real ticket on deptA
      const ticketRes = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
        departmentId: deptA.id,
        dispenserId: disp1.id
      });
      assert.strictEqual(ticketRes.status, 200);
      const validTicket = ticketRes.body.ticket;

      // Invalid ticket number must be rejected with 404
      const badVerify = await makeHttpRequest(appPort, 'POST', '/api/feedback/kiosk/verify-ticket', adminAuth, {
        ticketNumber: 'NONEXISTENT-999',
        dispenserId: disp1.id
      });
      assert.strictEqual(badVerify.status, 404);
      assert.strictEqual(badVerify.body.code, 'TICKET_NOT_FOUND');

      // Valid ticket number succeeds and returns zero applicant PII
      const goodVerify = await makeHttpRequest(appPort, 'POST', '/api/feedback/kiosk/verify-ticket', adminAuth, {
        ticketNumber: validTicket.ticketNumber,
        dispenserId: disp1.id
      });
      assert.strictEqual(goodVerify.status, 200);
      assert.strictEqual(goodVerify.body.ticket.id, validTicket.id);
      assert.strictEqual(goodVerify.body.ticket.ticketNumber, validTicket.ticketNumber);

      // Submit feedback linked to valid ticket
      const linkedSub = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: customQ.id,
        questionnaireVersionId: customQ.activeVersion.id,
        departmentId: deptA.id,
        ticketId: validTicket.id,
        ticketNumber: validTicket.ticketNumber,
        dispenserId: disp1.id,
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: {
          overall_rating: 4,
          visit_reason: 'inquiry',
          staff_helpful: true,
          extra_comment: 'Smooth experience'
        }
      });
      assert.strictEqual(linkedSub.status, 201, `Ticket-linked submit failed: ${linkedSub.text}`);

      const dbRow = await pool.query('SELECT is_anonymous, ticket_id, ticket_number_snapshot FROM feedback_submissions WHERE id = $1', [linkedSub.body.submissionId]);
      assert.strictEqual(dbRow.rows[0].is_anonymous, false);
      assert.strictEqual(dbRow.rows[0].ticket_id, validTicket.id);
      assert.strictEqual(dbRow.rows[0].ticket_number_snapshot, validTicket.ticketNumber);
    });

    await runTest('A6: Existing feedback records & reporting APIs preserved intact', async () => {
      const summary = await makeHttpRequest(appPort, 'GET', '/api/feedback/reports/summary', adminAuth);
      assert.strictEqual(summary.status, 200);
      assert.ok(summary.body.report.kpis.totalResponses >= 2, 'Expected preserved feedback records in summary');

      const list = await makeHttpRequest(appPort, 'GET', '/api/feedback/reports/responses', adminAuth);
      assert.strictEqual(list.status, 200);
      assert.ok(list.body.items.length >= 2, 'Expected preserved responses in responses API');
    });

    // ========================================================================
    // SECTION B: HEAD OFFICE CONNECTION REGRESSION TESTS
    // ========================================================================
    console.log('\n── Section B: Head Office Connection, Allowlist & Offline Outbox ──');

    await runTest('B1: Trusted Supabase project-ref allowlisting rejects arbitrary Supabase hosts & forbidden refs', () => {
      const prodEnv = { NODE_ENV: 'production' };

      // Trusted allowlisted central Head Office Supabase ref is accepted
      const allowed = headOfficeUrlValidator.validateHeadOfficeUrl(
        'https://unygusdidjexyehptagy.supabase.co/functions/v1/branch-sync-ingest',
        { env: prodEnv }
      );
      assert.strictEqual(allowed.hostname, 'unygusdidjexyehptagy.supabase.co');

      // Arbitrary Supabase host is rejected
      assert.throws(
        () => headOfficeUrlValidator.validateHeadOfficeUrl('https://attacker123456789012.supabase.co/functions/v1/branch-activate', { env: prodEnv }),
        (err) => err.code === 'QMS_UNTRUSTED_SUPABASE_HOST'
      );

      // Multi-level subdomain spoofing is rejected
      assert.throws(
        () => headOfficeUrlValidator.validateHeadOfficeUrl('https://evil.unygusdidjexyehptagy.supabase.co/functions/v1/branch-activate', { env: prodEnv }),
        (err) => err.code === 'QMS_UNTRUSTED_SUPABASE_HOST'
      );

      // Known Peshawar project ref is rejected
      assert.throws(
        () => headOfficeUrlValidator.validateHeadOfficeUrl('https://gyfhbulsjpzbretqykjy.supabase.co/functions/v1/branch-activate', { env: prodEnv }),
        (err) => err.code === 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE'
      );

      // Non-HTTPS rejected in production
      assert.throws(
        () => headOfficeUrlValidator.validateHeadOfficeUrl('http://headoffice.example.org', { env: prodEnv }),
        (err) => err.code === 'QMS_HTTPS_REQUIRED'
      );
    });

    await runTest('B2: Untrusted portal URL rejected by /api/settings/head-office/register without writing vault', async () => {
      const badPortalRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: 'https://randomevilproject123.supabase.co',
        activationCode: 'ACT-11223344-AABBCCDD'
      });
      assert.strictEqual(badPortalRes.status, 400);
      assert.strictEqual(badPortalRes.body.code, 'QMS_UNTRUSTED_SUPABASE_HOST');
      assert.strictEqual(branchVault.hasCredentials(), false);
    });

    await runTest('B3: Invalid activation code rejected without leaking secrets or activating vault', async () => {
      const invalidCode = 'ACT-DEADBEEF-00112233';
      const res = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: invalidCode
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(branchVault.hasCredentials(), false);
      assert.strictEqual(res.text.includes(invalidCode), false, 'Activation code must not be echoed in error response');
    });

    const branchId = crypto.randomUUID();
    const validCode = 'ACT-CAFEBABE-12345678';
    await runTest('B4: Valid activation connects via DPAPI, verifies portal, and exposes zero plaintext credentials', async () => {
      gateway.state.activationCodes.set(validCode, {
        branchId,
        branchCode: 'BR-MAIN-01',
        branchName: 'Central Universal Branch',
        used: false
      });

      const res = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: validCode,
        autoSyncEnabled: true
      });
      assert.strictEqual(res.status, 200, `Activation failed: ${res.text}`);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.config.status, 'connected');
      assert.strictEqual(res.body.config.branchIdentity.branchId, branchId);
      assert.strictEqual(res.body.config.branchIdentity.branchName, 'Central Universal Branch');
      assert.strictEqual(branchVault.hasCredentials(), true);

      // Verify raw API key & activation code never appear in API responses
      const rawKey = branchVault.getCredentials().apiKey;
      const cfgRes = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
      assert.strictEqual(cfgRes.status, 200);
      assert.strictEqual(res.text.includes(rawKey), false, 'Register response must never expose raw API key');
      assert.strictEqual(res.text.includes(validCode), false, 'Register response must never expose activation code');
      assert.strictEqual(cfgRes.text.includes(rawKey), false, 'Config GET must never expose raw API key');
      assert.strictEqual(cfgRes.text.includes(validCode), false, 'Config GET must never expose activation code');
    });

    await runTest('B5: Reconnection after temporary internet loss drains buffered pending outbox events', async () => {
      // Simulate internet outage
      gateway.state.online = false;
      const tOffline = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
        departmentId: deptA.id,
        dispenserId: disp1.id
      });
      assert.strictEqual(tOffline.status, 200, 'Local ticket generation must work during internet outage');

      const offlineSync = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
      assert.strictEqual(offlineSync.body.success, false);

      const downState = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
      assert.strictEqual(downState.body.status, 'reconnecting');
      assert.ok(downState.body.syncTelemetry.pendingEvents > 0, 'Pending events must buffer while offline');

      // Restore internet connectivity and drain buffered outbox (handle background loop overlap cleanly)
      gateway.state.online = true;
      let syncNowRes = null;
      for (let pass = 0; pass < 6; pass++) {
        syncNowRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
        assert.strictEqual(syncNowRes.status, 200);
        assert.strictEqual(syncNowRes.body.success, true);
        if (syncNowRes.body.config.syncTelemetry.pendingEvents === 0) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.strictEqual(syncNowRes.body.config.status, 'connected');
      if (syncNowRes.body.config.syncTelemetry.pendingEvents !== 0) {
        const rem = await pool.query(`
          SELECT o.id, o.entity_type, o.operation, o.entity_id, d.status, d.attempts, d.last_error, d.next_retry_at
          FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
          WHERE d.status IS NULL OR d.status <> 'delivered'
          ORDER BY o.id ASC
        `);
        assert.strictEqual(
          syncNowRes.body.config.syncTelemetry.pendingEvents,
          0,
          `All pending events should drain after reconnect; remaining=${JSON.stringify(rem.rows)} lastSyncResult=${JSON.stringify(syncNowRes.body.syncResult)}`
        );
      }
      assert.ok(syncNowRes.body.config.syncTelemetry.lastSuccessfulSyncAt, 'Last successful sync timestamp must be populated');
    });

    await runTest('B6: Disconnecting clears DPAPI credentials but preserves tickets, feedback, history & pending outbox events', async () => {
      // Buffer one pending event while offline before disconnecting
      gateway.state.online = false;
      await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
        departmentId: deptA.id,
        dispenserId: disp1.id
      });
      const ticketsBefore = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c;
      const feedbackBefore = (await pool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      const outboxBefore = (await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox')).rows[0].c;

      const discRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/disconnect', adminAuth, {});
      assert.strictEqual(discRes.status, 200);
      assert.strictEqual(discRes.body.success, true);
      assert.strictEqual(branchVault.hasCredentials(), false);
      assert.strictEqual(discRes.body.config.isRegistered, false);
      assert.ok(discRes.body.config.syncTelemetry.pendingEvents > 0, 'Pending outbox events must remain visible & preserved after disconnect');

      const ticketsAfter = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c;
      const feedbackAfter = (await pool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      const outboxAfter = (await pool.query('SELECT COUNT(*)::int AS c FROM sync_outbox')).rows[0].c;
      assert.strictEqual(ticketsAfter, ticketsBefore, 'Disconnect must not delete tickets');
      assert.strictEqual(feedbackAfter, feedbackBefore, 'Disconnect must not delete feedback');
      assert.ok(outboxAfter >= outboxBefore, 'Disconnect must not delete pending outbox events');
      gateway.state.online = true;
    });

    // ========================================================================
    // SECTION C: TICKET SEQUENCING & ADMIN UI REGRESSION TESTS
    // ========================================================================
    console.log('\n── Section C: Automatic Midnight Rollover, Concurrency & Admin Controls ──');

    await runTest('C1: Branch-local timezone midnight boundaries work accurately across timezones', () => {
      // Asia/Karachi (UTC+5): 2026-12-01T18:59:59Z is 2026-12-01 23:59:59 PKT; +1s is 2026-12-02 00:00:00 PKT
      const pktBefore = new Date('2026-12-01T18:59:59.000Z');
      const pktAfter = new Date('2026-12-01T19:00:00.000Z');
      assert.strictEqual(branchTimezone.formatLocalDateString(pktBefore, 'Asia/Karachi'), '2026-12-01');
      assert.strictEqual(branchTimezone.formatLocalDateString(pktAfter, 'Asia/Karachi'), '2026-12-02');
      assert.strictEqual(branchTimezone.getTodayBounds('Asia/Karachi', pktBefore).nextMidnightISO, '2026-12-01T19:00:00.000Z');

      // Asia/Kolkata (UTC+5:30): 2026-12-01T18:29:59Z is 2026-12-01; 18:30:00Z is 2026-12-02
      assert.strictEqual(branchTimezone.formatLocalDateString(new Date('2026-12-01T18:29:59.000Z'), 'Asia/Kolkata'), '2026-12-01');
      assert.strictEqual(branchTimezone.formatLocalDateString(new Date('2026-12-01T18:30:00.000Z'), 'Asia/Kolkata'), '2026-12-02');

      // UTC
      assert.strictEqual(branchTimezone.getTodayBounds('UTC', new Date('2026-12-01T23:59:00.000Z')).nextMidnightISO, '2026-12-02T00:00:00.000Z');
    });

    await runTest('C2: Automatic branch-local date rollover starts at configured initial_sequence & leaves existing tickets untouched', async () => {
      try {
        // Configure branch timezone explicitly to Asia/Dubai and verify fn_get_branch_timezone()
        await pool.query("UPDATE system_settings SET timezone = 'Asia/Dubai', updated_at = NOW()");
        const tzRes = await pool.query('SELECT fn_get_branch_timezone() AS tz');
        assert.strictEqual(tzRes.rows[0].tz, 'Asia/Dubai');

        // Create existing yesterday tickets in waiting, skipped, completed, and cancelled states
        const priorTicketIds = [];
        for (const st of ['waiting', 'skipped', 'completed', 'cancelled']) {
          const ins = await pool.query(
            `INSERT INTO tickets (ticket_number, department_id, priority, status, generated_at)
             VALUES ($1, $2, 'normal', $3, NOW() - INTERVAL '26 hours') RETURNING id`,
            [`G09${priorTicketIds.length + 1}`, deptA.id, st]
          );
          priorTicketIds.push({ id: ins.rows[0].id, status: st, num: `G09${priorTicketIds.length + 1}` });
        }

        // Simulate departments still on yesterday's sequence_date with prior sequences (offline — zero Head Office)
        assert.strictEqual(branchVault.hasCredentials(), false);
        await pool.query(
          `UPDATE departments SET current_sequence = 94, sequence_date = ((NOW() AT TIME ZONE 'Asia/Dubai')::DATE - 1) WHERE id = $1`,
          [deptA.id]
        );
        await pool.query(
          `UPDATE departments SET current_sequence = 145, sequence_date = ((NOW() AT TIME ZONE 'Asia/Dubai')::DATE - 1) WHERE id = $1`,
          [deptB.id]
        );

        // First eligible ticket of new date on deptA (initial_sequence = 1) -> G001 automatically
        const tA1 = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
          departmentId: deptA.id,
          dispenserId: disp1.id,
          requestId: crypto.randomUUID()
        });
        assert.strictEqual(tA1.status, 200, `Auto-rollover deptA failed: ${tA1.text}`);
        assert.strictEqual(tA1.body.ticket.ticketNumber, 'G001', 'First ticket of new date must start at G001');

        // First eligible ticket of new date on deptB (configured initial_sequence = 100) -> P100 automatically
        const tB1 = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
          departmentId: deptB.id,
          dispenserId: disp2.id,
          requestId: crypto.randomUUID()
        });
        assert.strictEqual(tB1.status, 200, `Auto-rollover deptB failed: ${tB1.text}`);
        assert.strictEqual(tB1.body.ticket.ticketNumber, 'P100', 'First ticket of new date must start at configured initial_sequence P100');

        // Verify daily queue maintenance is idempotent even when branch timezone (Asia/Dubai) differs from OS timezone
        const maintCrossTz = await dal.performDailyQueueReset();
        assert.strictEqual(maintCrossTz.rolledOverCount, 0, 'Already-rolled-over departments must not re-reset across different OS vs branch timezones');

        // Verify all existing prior-day tickets kept exact IDs, ticket numbers & statuses
        for (const prior of priorTicketIds) {
          const check = await pool.query('SELECT id, ticket_number, status FROM tickets WHERE id = $1', [prior.id]);
          assert.strictEqual(check.rows.length, 1, `Prior ticket ${prior.num} must not be deleted`);
          assert.strictEqual(check.rows[0].ticket_number, prior.num);
          assert.strictEqual(check.rows[0].status, prior.status, `Prior ticket status ${prior.status} must remain unchanged`);
        }
      } finally {
        // Restore default timezone for subsequent checks
        await pool.query("UPDATE system_settings SET timezone = 'Asia/Karachi', updated_at = NOW()");
      }
    });

    await runTest('C3: Concurrent ticket generation across multiple dispensers at midnight rollover creates zero duplicates', async () => {
      // Put deptA back to yesterday to test simultaneous rollover race across DISP-T1 & DISP-T2
      await pool.query(
        `UPDATE departments SET current_sequence = 55, sequence_date = ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE - 1) WHERE id = $1`,
        [deptA.id]
      );

      const totalConcurrent = 24;
      const requests = Array.from({ length: totalConcurrent }, (_, i) => {
        const disp = i % 2 === 0 ? disp1 : disp2;
        return makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
          departmentId: deptA.id,
          dispenserId: disp.id,
          requestId: crypto.randomUUID()
        });
      });

      const responses = await Promise.all(requests);
      for (const r of responses) {
        assert.strictEqual(r.status, 200, `Concurrent request failed: ${r.text}`);
      }
      const numbers = responses.map((r) => r.body.ticket.ticketNumber).sort();
      const uniqueNumbers = new Set(numbers);
      assert.strictEqual(uniqueNumbers.size, totalConcurrent, `Duplicate ticket numbers detected! Got: ${numbers.join(', ')}`);
      assert.strictEqual(numbers[0], 'G001', 'Lowest allocated ticket after midnight rollover must be G001');
      assert.strictEqual(numbers[numbers.length - 1], `G${String(totalConcurrent).padStart(3, '0')}`, 'Sequence must be contiguous with zero gaps');
    });

    await runTest('C4: Application restarts around midnight never cause duplicate resets', async () => {
      // After C3, deptA is on today at sequence 24
      const seqBefore = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [deptA.id])).rows[0].current_sequence;
      assert.strictEqual(seqBefore, 24);

      // Simulate 3 application restarts calling performDailyQueueReset()
      await dal.performDailyQueueReset();
      await dal.performDailyQueueReset();
      await dal.performDailyQueueReset();

      const seqAfter = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [deptA.id])).rows[0].current_sequence;
      assert.strictEqual(seqAfter, 24, 'Restarting after rollover/issuance must never reset current_sequence back to 0');

      const nextT = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
        departmentId: deptA.id,
        dispenserId: disp1.id
      });
      assert.strictEqual(nextT.body.ticket.ticketNumber, 'G025', 'Next ticket after restarts must continue cleanly at G025');
    });

    await runTest('C5: Manual reset authorization, confirmation, and non-destructive history preservation', async () => {
      // Unauthenticated -> 401
      const noAuth = await makeHttpRequest(appPort, 'GET', '/api/pending-queue/sequence');
      assert.strictEqual(noAuth.status, 401);

      // Non-admin operator -> 403
      const opAuth = await makeHttpRequest(appPort, 'GET', '/api/pending-queue/sequence', operatorAuth);
      assert.strictEqual(opAuth.status, 403);

      // Admin GET returns full sequence metadata (timezone, lastResetDate, nextAutomaticResetAt, departments)
      const seqInfo = await makeHttpRequest(appPort, 'GET', '/api/pending-queue/sequence', adminAuth);
      assert.strictEqual(seqInfo.status, 200);
      assert.strictEqual(seqInfo.body.timezone, 'Asia/Karachi');
      assert.ok(seqInfo.body.nextAutomaticResetAt, 'Must return nextAutomaticResetAt');
      assert.ok(seqInfo.body.lastResetDate, 'Must return lastResetDate');
      const dA = seqInfo.body.departments.find((d) => d.id === deptA.id);
      assert.ok(dA && dA.effectiveCurrentSequence === 25);

      // Missing confirmation phrase -> 400
      const badConfirm = await makeHttpRequest(appPort, 'POST', '/api/pending-queue/sequence/reset', adminAuth, {
        requestId: crypto.randomUUID(),
        confirmation: 'WRONG',
        departments: [{ id: dA.id, current_sequence: dA.current_sequence, reset_id: dA.reset_id, prefix: dA.prefix }]
      });
      assert.strictEqual(badConfirm.status, 400);

      // Authorized admin with exact confirmation resets sequence without modifying existing tickets
      const ticketCountBefore = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets WHERE department_id = $1', [deptA.id])).rows[0].c;
      const okReset = await makeHttpRequest(appPort, 'POST', '/api/pending-queue/sequence/reset', adminAuth, {
        requestId: crypto.randomUUID(),
        confirmation: 'RESET NUMBERING',
        departments: [{ id: dA.id, current_sequence: dA.current_sequence, reset_id: dA.reset_id, prefix: dA.prefix }]
      });
      assert.strictEqual(okReset.status, 200, `Manual reset failed: ${okReset.text}`);
      assert.strictEqual(okReset.body.success, true);

      const ticketCountAfter = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets WHERE department_id = $1', [deptA.id])).rows[0].c;
      assert.strictEqual(ticketCountAfter, ticketCountBefore, 'Manual reset must not delete existing tickets');

      const postResetTicket = await makeHttpRequest(appPort, 'POST', '/api/tickets/generate', adminAuth, {
        departmentId: deptA.id,
        dispenserId: disp1.id,
        requestId: crypto.randomUUID()
      });
      assert.strictEqual(postResetTicket.status, 200, `Post-reset ticket failed: ${postResetTicket.text}`);
      assert.strictEqual(postResetTicket.body.ticket.ticketNumber, 'G001', 'First ticket after manual reset must start at G001');
    });

    await runTest('C6: Admin header consolidates ticket reset into "Ticket Sequence" while preserving All Tickets & Clear Pending Tickets', () => {
      const adminSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/AdminDashboard.js'), 'utf8');
      const tsqSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/TicketSequenceControl.js'), 'utf8');
      const clearSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/PendingQueueClear.js'), 'utf8');
      const regSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/TicketRegister.js'), 'utf8');
      const indexHtml = fs.readFileSync(path.join(ROOT, 'frontend/public/index.html'), 'utf8');

      assert.ok(adminSrc.includes('<TicketSequenceControl />'), 'AdminDashboard header must render consolidated TicketSequenceControl');
      assert.ok(adminSrc.includes('<TicketRegister />'), 'AdminDashboard header must preserve TicketRegister (All Tickets)');
      assert.ok(adminSrc.includes('<PendingQueueClear />'), 'AdminDashboard header must preserve PendingQueueClear (Clear Pending Tickets)');
      assert.strictEqual(clearSrc.includes('Reset Ticket Number Sequence'), false, 'Duplicate sequence-reset button must be removed from PendingQueueClear');
      assert.strictEqual(clearSrc.includes('HitzQmsSequenceReset'), false, 'Legacy HitzQmsSequenceReset hook must be removed from PendingQueueClear');
      const i18nSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/utils/i18n.js'), 'utf8');
      assert.ok(
        clearSrc.includes('Clear Pending Tickets') || (clearSrc.includes("t('dashboard.clearPending')") && i18nSrc.includes("'dashboard.clearPending'")),
        'Clear Pending Tickets/Queue control must remain accessible via i18n'
      );
      assert.ok(
        regSrc.includes('All Tickets') || (regSrc.includes("t('dashboard.ticketRegister')") && i18nSrc.includes("'dashboard.ticketRegister'")),
        'All Tickets / Ticket Register control must remain accessible via i18n'
      );
      assert.strictEqual(indexHtml.includes('sequence-reset-v1.js'), false, 'Legacy vanilla sequence-reset-v1.js script must be removed from index.html');
      assert.ok(tsqSrc.includes('Ticket Sequence'), 'Control must be clearly labeled Ticket Sequence');
      assert.ok(tsqSrc.includes('Last Reset Date'), 'Control must display Last Reset Date');
      assert.ok(tsqSrc.includes('Next Automatic Reset'), 'Control must display Next Automatic Reset time');
      assert.ok(tsqSrc.includes('RESET NUMBERING'), 'Control must require explicit confirmation before manual reset');
    });

  } finally {
    try { require('../backend/services/headOfficeSyncPublisher').stop(); } catch (_) {}
    try { require('../backend/services/headOfficeFeedbackSyncWorker').stop(); } catch (_) {}
    if (appServer) await new Promise((r) => appServer.close(r));
    await gateway.stop().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    cluster.stop();
    process.env = savedEnv;
  }

  console.log('\n========================================================================');
  console.log(`  FOCUSED IMPROVEMENTS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
