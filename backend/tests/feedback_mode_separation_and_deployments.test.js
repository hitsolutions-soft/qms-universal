'use strict';

/**
 * ============================================================================
 * Integration & HTTP Route Verification Suite:
 * Feedback Mode Separation & Three Independent Deployment Methods
 * ============================================================================
 *
 * Uses a disposable isolated PostgreSQL 15.19 instance (never touches dev/prod DB)
 * and exercises the REAL backend routes:
 *  - backend/routes/dispensers.js
 *  - backend/routes/tickets.js
 *  - backend/routes/feedback.js
 *  - backend/services/feedbackPosterService.js
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');
const express = require('express');
const { Pool } = require('pg');

const Migrator = require('../db/migrator');
const jwtSecretService = require('../services/jwtSecretService');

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

function httpRequest(port, method, urlPath, { headers = {}, body = null, rawBuffer = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' ? JSON.stringify(body) : body;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (rawBuffer) {
          return resolve({ status: res.statusCode, headers: res.headers, buffer: buf });
        }
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function main() {
  let tmpDir = null;
  let pgDataDir = null;
  let server = null;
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
    const pgPort = await getFreePort();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-fb-sep-'));
    pgDataDir = path.join(tmpDir, 'pgdata');
    const logFile = path.join(tmpDir, 'pg.log');

    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], {
      stdio: 'pipe',
      windowsHide: true
    });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', logFile, '-o', `-p ${pgPort} -k "${tmpDir}" -h 127.0.0.1`, 'start'], {
      stdio: 'ignore',
      windowsHide: true
    });
    execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(pgPort), '-U', 'postgres', '-c', 'CREATE DATABASE qms_fb_sep;'], {
      stdio: 'pipe',
      windowsHide: true
    });

    // Point DAL to our disposable test PostgreSQL before requiring routes
    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(pgPort);
    process.env.DB_USER = 'postgres';
    process.env.DB_PASSWORD = '';
    process.env.DB_NAME = 'qms_fb_sep';
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${pgPort}/qms_fb_sep`;
    process.env.NODE_ENV = 'test';

    pool = new Pool({ host: '127.0.0.1', port: pgPort, user: 'postgres', database: 'qms_fb_sep' });
    const migrator = new Migrator(pool);
    const migRes = await migrator.migrate();
    assert.strictEqual(migRes.errors.length, 0, `Migration errors: ${JSON.stringify(migRes.errors)}`);

    // Bind localPgPool directly to our isolated disposable test PostgreSQL cluster
    const localPgPool = require('../config/localPgPool');
    localPgPool._pool = pool;
    localPgPool._state = localPgPool.PG_STATES.CONNECTED;
    const dal = require('../config/dal');

    // Seed an active department & admin user + JWT token
    const dept = await dal.createDepartment({
      name: 'General Outpatient',
      code: 'OPD',
      prefix: 'A',
      description: 'General OPD',
      active: true
    });

    const jwt = require('jsonwebtoken');
    const adminUser = await dal.createUser({
      username: 'fb_test_admin',
      password: 'hashed_password_placeholder',
      role: 'admin',
      permissions: { canGenerateTickets: true, canCallTokens: true, canManageCounters: true, canViewReports: true },
      isActive: true
    });

    const adminToken = jwt.sign(
      {
        userId: adminUser.id,
        id: adminUser.id,
        username: adminUser.username,
        role: 'admin',
        tokenVersion: adminUser.token_version || 1
      },
      jwtSecretService.getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    // Mount real routers on an ephemeral Express app
    const app = express();
    app.use(express.json());
    app.use('/api/dispensers', require('../routes/dispensers'));
    app.use('/api/tickets', require('../routes/tickets'));
    app.use('/api/feedback', require('../routes/feedback'));

    const httpPort = await getFreePort();
    await new Promise((resolve) => {
      server = app.listen(httpPort, '127.0.0.1', resolve);
    });

    console.log('\n🧪 Running Feedback Mode Separation & 3-Channel Deployment Integration Tests...\n');

    let ticketDispenser = null;
    let feedbackDispenser = null;
    let defaultQuestionnaire = null;

    await test('Ticket Mode dispenser preserves printing settings and generates tickets normally', async () => {
      const createRes = await httpRequest(httpPort, 'POST', '/api/dispensers', {
        headers: adminHeaders,
        body: {
          dispenserId: 'TICKET-01',
          name: 'Lobby Ticket Kiosk',
          location: 'Main Lobby',
          deviceMode: 'ticket',
          departments: [dept.id],
          settings: { printEnabled: true, autoPrint: true }
        }
      });
      assert.strictEqual(createRes.status, 201, `Create ticket dispenser failed: ${createRes.text}`);
      ticketDispenser = createRes.json.dispenser;
      assert.strictEqual(ticketDispenser.deviceMode, 'ticket');
      assert.strictEqual(ticketDispenser.settings.printEnabled, true);
      assert.ok(ticketDispenser.kioskUrl.includes('/#/dispenser/TICKET-01'));

      const genRes = await httpRequest(httpPort, 'POST', '/api/tickets/generate', {
        headers: adminHeaders,
        body: { departmentId: dept.id, dispenserId: ticketDispenser.id }
      });
      assert.ok([200, 201].includes(genRes.status), `Ticket generation failed: ${genRes.text}`);
      assert.ok(genRes.json.ticket && genRes.json.ticket.ticketNumber, 'Expected generated ticket number');
    });

    await test('Feedback Mode dispenser disables printing, routes to /#/feedback-kiosk, and supports admin CRUD', async () => {
      const createRes = await httpRequest(httpPort, 'POST', '/api/dispensers', {
        headers: adminHeaders,
        body: {
          dispenserId: 'FB-KIOSK-01',
          name: 'Exit Feedback Kiosk',
          location: 'Exit Hall',
          deviceMode: 'feedback',
          departments: [dept.id],
          settings: { printEnabled: true, autoPrint: true },
          feedbackSettings: { defaultLanguage: 'ur', autoResetSeconds: 8, allowTicketLink: true }
        }
      });
      assert.strictEqual(createRes.status, 201, `Create feedback dispenser failed: ${createRes.text}`);
      feedbackDispenser = createRes.json.dispenser;
      assert.strictEqual(feedbackDispenser.deviceMode, 'feedback');
      assert.strictEqual(feedbackDispenser.settings.printEnabled, false, 'Feedback mode must force printEnabled=false');
      assert.strictEqual(feedbackDispenser.settings.autoPrint, false, 'Feedback mode must force autoPrint=false');
      assert.ok(feedbackDispenser.kioskUrl.includes('/#/feedback-kiosk/FB-KIOSK-01'));

      // Admin PUT update & PATCH toggle MUST work on feedback dispensers (verifies multi-match fix)
      const putRes = await httpRequest(httpPort, 'PUT', `/api/dispensers/${feedbackDispenser.id}`, {
        headers: adminHeaders,
        body: { name: 'Exit Feedback Kiosk Updated', location: 'Main Exit' }
      });
      assert.strictEqual(putRes.status, 200, `PUT feedback dispenser failed: ${putRes.text}`);
      assert.strictEqual(putRes.json.dispenser.settings.printEnabled, false);

      const toggleRes = await httpRequest(httpPort, 'PATCH', `/api/dispensers/${feedbackDispenser.id}/toggle`, {
        headers: adminHeaders,
        body: { enabled: true }
      });
      assert.strictEqual(toggleRes.status, 200, `Toggle feedback dispenser failed: ${toggleRes.text}`);
    });

    await test('Feedback Mode strictly blocks ticket generation (403) and printer diagnostics (400)', async () => {
      const beforeTickets = await pool.query('SELECT COUNT(*)::int AS c FROM tickets');

      const genRes = await httpRequest(httpPort, 'POST', '/api/tickets/generate', {
        headers: adminHeaders,
        body: { departmentId: dept.id, dispenserId: feedbackDispenser.id }
      });
      assert.strictEqual(genRes.status, 403, `Expected 403 for feedback dispenser ticket generation, got ${genRes.status}: ${genRes.text}`);
      assert.strictEqual(genRes.json.code, 'FEEDBACK_MODE_NO_TICKETS');

      const printerRes = await httpRequest(httpPort, 'POST', `/api/dispensers/${feedbackDispenser.id}/check-printer`, {
        headers: adminHeaders,
        body: {}
      });
      assert.strictEqual(printerRes.status, 400, `Expected 400 for feedback dispenser printer check, got ${printerRes.status}: ${printerRes.text}`);
      assert.strictEqual(printerRes.json.code, 'FEEDBACK_MODE_NO_PRINTER');

      const afterTickets = await pool.query('SELECT COUNT(*)::int AS c FROM tickets');
      assert.strictEqual(afterTickets.rows[0].c, beforeTickets.rows[0].c, 'Zero tickets may be created in Feedback Mode');
    });

    await test('Questionnaire device assignment & Deployment A (Touchscreen Feedback Kiosk) submission + outbox', async () => {
      const qListRes = await httpRequest(httpPort, 'GET', '/api/feedback/questionnaires', { headers: adminHeaders });
      assert.strictEqual(qListRes.status, 200);
      defaultQuestionnaire = qListRes.json.questionnaires.find((q) => q.publishedVersionNumber);
      assert.ok(defaultQuestionnaire, 'Expected seeded published questionnaire');

      const assignRes = await httpRequest(httpPort, 'PUT', `/api/feedback/questionnaires/${defaultQuestionnaire.id}/assign-devices`, {
        headers: adminHeaders,
        body: { dispenserIds: [feedbackDispenser.id] }
      });
      assert.strictEqual(assignRes.status, 200, `Assign devices failed: ${assignRes.text}`);

      const devRes = await httpRequest(httpPort, 'GET', '/api/feedback/devices', { headers: adminHeaders });
      assert.strictEqual(devRes.status, 200);
      const found = devRes.json.devices.find((d) => d.id === feedbackDispenser.id);
      assert.ok(found && found.assignedQuestionnaireId === defaultQuestionnaire.id, 'Device should show assigned questionnaire');

      const cfgRes = await httpRequest(httpPort, 'GET', `/api/feedback/kiosk/config?dispenserId=${feedbackDispenser.id}`, { headers: adminHeaders });
      assert.strictEqual(cfgRes.status, 200, `Kiosk config failed: ${cfgRes.text}`);
      assert.strictEqual(cfgRes.json.questionnaire.id, defaultQuestionnaire.id);
      assert.ok(Array.isArray(cfgRes.json.availableQuestionnaires) && cfgRes.json.availableQuestionnaires.length >= 1);

      const idemKey = crypto.randomUUID();
      const subRes = await httpRequest(httpPort, 'POST', '/api/feedback/submissions', {
        headers: adminHeaders,
        body: {
          questionnaireId: defaultQuestionnaire.id,
          questionnaireVersionId: cfgRes.json.questionnaire.activeVersion.id,
          departmentId: dept.id,
          dispenserId: feedbackDispenser.id,
          language: 'ur',
          idempotencyKey: idemKey,
          answers: {
            overall_experience: 5,
            service_quality: 5,
            staff_courtesy: 5,
            waiting_time_acceptable: true,
            comments: 'بہترین سروس تھی'
          }
        }
      });
      assert.strictEqual(subRes.status, 201, `Kiosk submit failed: ${subRes.text}`);

      // Verify atomic outbox entry exists
      const outbox = await pool.query(
        `SELECT COUNT(*)::int AS c FROM sync_outbox WHERE entity_type = 'feedback_submission' AND entity_id = $1`,
        [subRes.json.submissionId]
      );
      assert.strictEqual(outbox.rows[0].c, 1, 'Expected 1 atomic outbox event for kiosk submission');
    });

    await test('Deployment B (Printable QR Feedback Poster) enforces public HTTPS, builds SVG & PDF, creates ZERO tickets', async () => {
      const ticketsBefore = await pool.query('SELECT COUNT(*)::int AS c FROM tickets');

      // 1. Missing publicBaseUrl must fail closed
      const missingRes = await httpRequest(httpPort, 'GET', `/api/feedback/questionnaires/${defaultQuestionnaire.id}/qr-poster`, {
        headers: adminHeaders
      });
      assert.strictEqual(missingRes.status, 400);
      assert.strictEqual(missingRes.json.code, 'PUBLIC_QR_URL_NOT_CONFIGURED');

      // 2. Private LAN / localhost URL must fail closed
      await pool.query(
        `UPDATE system_settings SET feedback_settings = jsonb_set(COALESCE(feedback_settings, '{}'::jsonb), '{publicBaseUrl}', '"http://192.168.1.25:5000"'::jsonb, TRUE)`
      );
      const lanRes = await httpRequest(httpPort, 'GET', `/api/feedback/questionnaires/${defaultQuestionnaire.id}/qr-poster`, {
        headers: adminHeaders
      });
      assert.strictEqual(lanRes.status, 400);
      assert.strictEqual(lanRes.json.code, 'INVALID_PUBLIC_QR_URL');

      // 3. Valid public HTTPS endpoint generates standalone QR SVG & print-ready PDF
      await pool.query(
        `UPDATE system_settings SET feedback_settings = jsonb_set(COALESCE(feedback_settings, '{}'::jsonb), '{publicBaseUrl}', '"https://feedback.example-hospital.org"'::jsonb, TRUE)`
      );
      const svgRes = await httpRequest(httpPort, 'GET', `/api/feedback/questionnaires/${defaultQuestionnaire.id}/qr-poster?departmentId=${dept.id}`, {
        headers: adminHeaders
      });
      assert.strictEqual(svgRes.status, 200, `QR poster SVG failed: ${svgRes.text}`);
      assert.ok(svgRes.json.poster.url.startsWith('https://feedback.example-hospital.org/#/feedback?q='), 'Poster URL must use public HTTPS');
      assert.ok(svgRes.json.poster.qrSvg.includes('<svg'), 'Expected valid SVG QR code');
      assert.strictEqual(svgRes.json.poster.departmentName, 'General Outpatient');

      const pdfRes = await httpRequest(httpPort, 'GET', `/api/feedback/questionnaires/${defaultQuestionnaire.id}/qr-poster/pdf?departmentId=${dept.id}`, {
        headers: adminHeaders,
        rawBuffer: true
      });
      assert.strictEqual(pdfRes.status, 200);
      assert.ok(String(pdfRes.headers['content-type']).includes('application/pdf'));
      assert.strictEqual(pdfRes.buffer.slice(0, 5).toString('ascii'), '%PDF-', 'Expected valid PDF header');
      assert.ok(pdfRes.buffer.length > 1500, 'Expected non-empty print-ready PDF poster');

      const ticketsAfter = await pool.query('SELECT COUNT(*)::int AS c FROM tickets');
      assert.strictEqual(ticketsAfter.rows[0].c, ticketsBefore.rows[0].c, 'QR Poster generation must NEVER create tickets');
    });

    await test('Deployment C (Existing Screen / Tablet Station) works without dispenser auth and uses unified backend', async () => {
      // No Authorization header at all — standalone tablet/screen LAN route
      const cfgRes = await httpRequest(httpPort, 'GET', `/api/feedback/station/config?questionnaireId=${defaultQuestionnaire.id}`);
      assert.strictEqual(cfgRes.status, 200, `Station config failed: ${cfgRes.text}`);
      assert.strictEqual(cfgRes.json.mode, 'station');
      assert.strictEqual(cfgRes.json.dispenser, null);
      assert.strictEqual(cfgRes.json.questionnaire.id, defaultQuestionnaire.id);

      const stationSubmit = await httpRequest(httpPort, 'POST', '/api/feedback/station/submissions', {
        body: {
          questionnaireId: defaultQuestionnaire.id,
          questionnaireVersionId: cfgRes.json.questionnaire.activeVersion.id,
          departmentId: dept.id,
          language: 'en',
          idempotencyKey: crypto.randomUUID(),
          answers: {
            overall_experience: 4,
            service_quality: 4,
            staff_courtesy: 4,
            waiting_time_acceptable: true,
            comments: 'Clean tablet feedback station experience'
          }
        }
      });
      assert.strictEqual(stationSubmit.status, 201, `Station submit failed: ${stationSubmit.text}`);
      assert.ok(stationSubmit.json.submissionId);

      const row = await pool.query(
        `SELECT ticket_id, dispenser_id, is_anonymous FROM feedback_submissions WHERE id = $1`,
        [stationSubmit.json.submissionId]
      );
      assert.strictEqual(row.rows[0].ticket_id, null, 'Station submission must remain anonymous with no ticket');
      assert.strictEqual(row.rows[0].dispenser_id, null);
      assert.strictEqual(row.rows[0].is_anonymous, true);

      const outbox = await pool.query(
        `SELECT COUNT(*)::int AS c FROM sync_outbox WHERE entity_type = 'feedback_submission' AND entity_id = $1`,
        [stationSubmit.json.submissionId]
      );
      assert.strictEqual(outbox.rows[0].c, 1, 'Station submission must reuse existing transactional outbox');
    });

    await test('Feedback kiosk & station department mapping excludes internal concurrency keys, UUIDs, and hidden departments', async () => {
      const { mapVisitorDepartments, isInternalDepartmentIdentifier } = require('../utils/feedbackDepartmentMapper');

      // Direct mapper unit assertions
      assert.strictEqual(isInternalDepartmentIdentifier('ZZ_CONCURRENCY_AR3A_1795605938189_342f10'), true);
      assert.strictEqual(isInternalDepartmentIdentifier('956a89f3-b454-4e68-af9c-0a36f3832cbb'), true);
      assert.strictEqual(isInternalDepartmentIdentifier('Cardiology & Diagnostic Center'), false);

      // Seed synthetic concurrency fixture, hidden department, and real bilingual department into disposable PG
      const realLongDept = await dal.createDepartment({
        name: 'Outpatient Cardiology & Diagnostic Consultation Center',
        code: 'CARD',
        prefix: 'C',
        active: true,
        displaySettings: {
          showInDispenser: true,
          backgroundColor: '#0f766e',
          labels: {
            en: 'Outpatient Cardiology & Diagnostic Consultation Center',
            ur: 'آؤٹ پیشنٹ کارڈیالوجی اور تشخیصی مشاورت مرکز'
          }
        }
      });
      await dal.createDepartment({
        name: 'ZZ_CONCURRENCY_AR3A_1795605938189_342f10',
        code: 'C1EX3H',
        prefix: 'AR3A',
        active: true
      });
      await dal.createDepartment({
        name: 'Back Office Hidden Dept',
        code: 'HIDN',
        prefix: 'H',
        active: true,
        displaySettings: { showInDispenser: false }
      });

      const stationCfg = await httpRequest(httpPort, 'GET', '/api/feedback/station/config');
      assert.strictEqual(stationCfg.status, 200);
      const stationNames = stationCfg.json.departments.map((d) => d.name);
      assert.ok(stationNames.includes('General Outpatient'), 'Expected real OPD department');
      assert.ok(stationNames.includes('Outpatient Cardiology & Diagnostic Consultation Center'), 'Expected real long-name department');
      assert.ok(!stationNames.some((n) => n.startsWith('ZZ_CONCURRENCY_')), 'Must NEVER expose ZZ_CONCURRENCY_* keys');
      assert.ok(!stationNames.includes('Back Office Hidden Dept'), 'Must NEVER expose showInDispenser=false departments');

      const mappedCard = stationCfg.json.departments.find((d) => d.id === realLongDept.id);
      assert.strictEqual(mappedCard.labels.ur, 'آؤٹ پیشنٹ کارڈیالوجی اور تشخیصی مشاورت مرکز');
      assert.strictEqual(mappedCard.code, 'CARD');

      // Verify dispenser configured department order is preserved on /kiosk/config
      const ordered = mapVisitorDepartments(
        [
          { id: dept.id, name: 'General Outpatient', code: 'OPD', active: true },
          { id: realLongDept.id, name: 'Cardiology', code: 'CARD', active: true }
        ],
        { allowedDepartments: [realLongDept.id, dept.id] }
      );
      assert.deepStrictEqual(ordered.map((d) => d.id), [realLongDept.id, dept.id]);
    });
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      const localPgPool = require('../config/localPgPool');
      localPgPool._pool = null;
      localPgPool._state = localPgPool.PG_STATES.DISCONNECTED;
    } catch (_) {}
    if (pool) await pool.end().catch(() => {});
    if (pgDataDir && fs.existsSync(pgDataDir)) {
      try {
        execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore', windowsHide: true });
      } catch (_) {}
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log(`\n========================================`);
  console.log(`Mode Separation & Deployments: ${passed} passed, ${failed} failed`);
  console.log(`========================================\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal test harness error:', err);
  process.exit(1);
});
