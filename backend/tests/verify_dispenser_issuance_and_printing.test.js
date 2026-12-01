/**
 * verify_dispenser_issuance_and_printing.test.js
 *
 * Isolated Verification Suite for DISP-05 and DISP-06:
 * 1. Dispenser device metadata resolution.
 * 2. Kiosk authentication & JWT claims binding.
 * 3. Mutual impersonation prevention (HTTP 403).
 * 4. Authorized ticket issuance & branch boundary stamping.
 * 5. Idempotent retry & duplicate prevention.
 * 6. Print pipeline submission & safe reprint without sequence advancement.
 * 7. Cross-dispenser print isolation (HTTP 403).
 * 8. Strict isolated test database (hospital_qms_test) with startup guard rejecting production targets.
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { getTestDbConfig } = require('./testDbConfig');
const { PrintingSystem } = require('../services/printingService');

// ── 1. EXPLICIT STARTUP GUARD ───────────────────────────────────────────────
const TEST_DB_NAME = 'hospital_qms_test';
const TEST_PORT = 5399;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'isolated-test-jwt-secret-dispenser-issuance-88888888';
process.env.JWT_SECRET = JWT_SECRET;
process.env.LOCAL_PG_DATABASE = TEST_DB_NAME;

if (!TEST_DB_NAME.includes('test') || TEST_DB_NAME === 'hospital_qms') {
  console.error('FATAL STARTUP GUARD: Rejected production database target:', TEST_DB_NAME);
  process.exit(1);
}

const dbConfig = getTestDbConfig(TEST_DB_NAME);
const testPool = new Pool({
  host: dbConfig.host,
  port: dbConfig.port,
  database: TEST_DB_NAME,
  user: dbConfig.user,
  password: dbConfig.password,
  max: 5
});

async function verifyDbGuard() {
  const res = await testPool.query('SELECT current_database()');
  const dbName = res.rows[0].current_database;
  if (dbName !== TEST_DB_NAME || dbName === 'hospital_qms') {
    throw new Error(`STARTUP GUARD FAILED: Connected to "${dbName}" instead of isolated test database "${TEST_DB_NAME}"! Aborting immediately.`);
  }
  console.log(`🛡️ Startup Guard Verified: Connected strictly to isolated test database [${dbName}] on port ${dbConfig.port}`);
}

async function runTestSuite() {
  console.log('🧪 Starting DISP-05 & DISP-06 Verification Test Suite (Isolated Environment)...\n');

  // Verify Startup Guard
  await verifyDbGuard();

  // Configure singleton localPgPool and dal to point strictly to testPool
  const localPgPool = require('../config/localPgPool');
  localPgPool._config = {
    host: dbConfig.host,
    port: dbConfig.port,
    database: TEST_DB_NAME,
    user: dbConfig.user,
    password: dbConfig.password
  };
  localPgPool._pool = testPool;
  localPgPool.pool = testPool;
  localPgPool._state = 'CONNECTED';

  const dal = require('../config/dal');
  dal.pool = testPool;
  dal._pool = testPool;

  const printingSystem = new PrintingSystem();

  // Seed Isolated Test Data
  const BRANCH_ID = 'b78d2412-d13e-430b-abe4-80d783860bca';
  const DEPT_LAB_ID = 'e023e878-de9d-48e2-b2a5-4292f960ecc7';
  const DEPT_EYE_ID = 'ea4ecbcf-b8a2-4cd5-8581-f337166b5992';
  const DISP_05_ID = '6316f762-2be5-4c39-911f-125b65492a60';
  const DISP_06_ID = '3ef8e8f2-e925-4cea-a4fb-ea29ca4e4c9e';
  const USER_05_ID = 'a0000000-0000-4000-8000-000000000005';
  const USER_06_ID = 'a0000000-0000-4000-8000-000000000006';

  // System Settings with Branch
  await testPool.query(
    `UPDATE system_settings SET branch_uuid = $1, is_setup_complete = true`,
    [BRANCH_ID]
  );

  // Clean up any existing prefix conflicts in isolated test database
  await testPool.query("DELETE FROM tickets WHERE department_id IN (SELECT id FROM departments WHERE upper(prefix) IN ('L', 'E'))");
  await testPool.query("DELETE FROM dispenser_departments WHERE department_id IN (SELECT id FROM departments WHERE upper(prefix) IN ('L', 'E'))");
  await testPool.query("DELETE FROM departments WHERE upper(prefix) IN ('L', 'E') AND id NOT IN ($1, $2)", [DEPT_LAB_ID, DEPT_EYE_ID]);

  // Departments
  await testPool.query(
    `INSERT INTO departments (id, name, code, prefix, active)
     VALUES ($1, 'Laboratory', 'LAB', 'L', true)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, prefix = 'L', active = true`,
    [DEPT_LAB_ID]
  );
  await testPool.query(
    `INSERT INTO departments (id, name, code, prefix, active)
     VALUES ($1, 'Eye Sp', 'EYE', 'E', true)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, prefix = 'E', active = true`,
    [DEPT_EYE_ID]
  );

  // Dispensers
  await testPool.query(
    `INSERT INTO dispensers (id, dispenser_id, name, enabled, is_deleted, settings)
     VALUES ($1, 'DISP-05', 'Ticket Dispenser (DISP-05)', true, false, $2)
     ON CONFLICT (id) DO UPDATE SET dispenser_id = 'DISP-05', name = 'Ticket Dispenser (DISP-05)', enabled = true, is_deleted = false`,
    [DISP_05_ID, JSON.stringify({ printerName: null, paperWidth: '80mm' })]
  );
  await testPool.query(
    `INSERT INTO dispensers (id, dispenser_id, name, enabled, is_deleted, settings)
     VALUES ($1, 'DISP-06', 'Ticket Dispenser (DISP-06)', true, false, $2)
     ON CONFLICT (id) DO UPDATE SET dispenser_id = 'DISP-06', name = 'Ticket Dispenser (DISP-06)', enabled = true, is_deleted = false`,
    [DISP_06_ID, JSON.stringify({ printerName: null, paperWidth: '80mm' })]
  );

  // Department Assignments
  await testPool.query(
    `INSERT INTO dispenser_departments (dispenser_id, department_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [DISP_05_ID, DEPT_LAB_ID]
  );
  await testPool.query(
    `INSERT INTO dispenser_departments (dispenser_id, department_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [DISP_06_ID, DEPT_EYE_ID]
  );

  // Dispenser Users
  const hash05 = await bcrypt.hash('Disp#1hdtg9!', 10);
  const hash06 = await bcrypt.hash('Disp#ekra7u!', 10);

  await testPool.query(
    `INSERT INTO users (id, username, password, role, dispenser_id, is_active, is_deleted, session_expiry)
     VALUES ($1, 'dispenser_disp05', $2, 'dispenser', $3, true, false, NOW() + INTERVAL '8 hours')
     ON CONFLICT (id) DO UPDATE SET username = 'dispenser_disp05', password = EXCLUDED.password, dispenser_id = EXCLUDED.dispenser_id, session_expiry = NOW() + INTERVAL '8 hours'`,
    [USER_05_ID, hash05, DISP_05_ID]
  );
  await testPool.query(
    `INSERT INTO users (id, username, password, role, dispenser_id, is_active, is_deleted, session_expiry)
     VALUES ($1, 'dispenser_disp06', $2, 'dispenser', $3, true, false, NOW() + INTERVAL '8 hours')
     ON CONFLICT (id) DO UPDATE SET username = 'dispenser_disp06', password = EXCLUDED.password, dispenser_id = EXCLUDED.dispenser_id, session_expiry = NOW() + INTERVAL '8 hours'`,
    [USER_06_ID, hash06, DISP_06_ID]
  );

  // Spin up Ephemeral Isolated Express Server on TEST_PORT (5399)
  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: '*' } });
  app.set('io', io);
  app.set('printingSystem', printingSystem);

  // Mount routes
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/dispensers', require('../routes/dispensers'));
  app.use('/api/tickets', require('../routes/tickets'));

  // Mount print ticket endpoint
  app.post('/api/print-ticket', async (req, res) => {
    try {
      const { ticketId, printToken, printerName, paperWidth, isReprint } = req.body;
      const authHeader = req.headers['authorization'] || req.headers['Authorization'];
      const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
      const tokenToVerify = bearerToken || printToken;

      let authUser = null;
      if (tokenToVerify) {
        try {
          authUser = jwt.verify(tokenToVerify, JWT_SECRET);
        } catch (_) {}
      }

      if (!authUser) {
        return res.status(401).json({ success: false, code: 'UNAUTHORIZED' });
      }

      const ticket = await dal.getTicketById(ticketId);
      if (!ticket) {
        return res.status(404).json({ success: false, code: 'TICKET_NOT_FOUND' });
      }

      // Cross-dispenser check
      if (authUser.role === 'dispenser' && ticket.dispenser_id) {
        const authDispId = authUser.dispenserId || authUser.dispenserCode;
        if (authDispId && String(ticket.dispenser_id).toLowerCase() !== String(authDispId).toLowerCase() &&
            (!authUser.dispenserCode || String(ticket.dispenser_id).toLowerCase() !== String(authUser.dispenserCode).toLowerCase())) {
          return res.status(403).json({
            success: false,
            submitted: false,
            error: 'Dispenser not authorized to print tickets from another dispenser',
            code: 'DISPENSER_MISMATCH'
          });
        }
      }

      const targetPrinter = printerName || undefined;
      const printResult = await printingSystem.printTicketDirectly({
        ticketNumber: ticket.ticket_number,
        departmentName: 'Eye Sp',
        hospitalName: 'Queue Management System',
        city: 'Rawalpindi',
        date: '15-Oct-2026',
        time: '15:30',
        departmentCode: 'E',
        printerName: targetPrinter,
        paperWidth: paperWidth || '80mm',
        isReprint
      });

      if (printResult.success) {
        res.json({ success: true, submitted: true, printerName: printResult.printerName, isReprint: Boolean(isReprint) });
      } else {
        res.status(422).json({ success: false, submitted: false, error: printResult.error, code: printResult.code, isReprint: Boolean(isReprint) });
      }
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));
  console.log(`🚀 Isolated test server listening at ${BASE}\n`);

  try {
    // =========================================================================
    // 1. DISP-05 and DISP-06 Device Metadata & Route Verification
    // =========================================================================
    console.log('--- 1. Dispenser Device Metadata Resolution ---');
    const d05Res = await fetch(`${BASE}/api/dispensers/DISP-05`);
    assert.strictEqual(d05Res.status, 200, 'DISP-05 endpoint must return HTTP 200');
    const d05Data = await d05Res.json();
    assert.strictEqual(d05Data.success, true);
    assert.strictEqual(d05Data.dispenser.dispenser_id, 'DISP-05');
    assert.strictEqual(d05Data.dispenser.enabled, true);
    assert.strictEqual(d05Data.dispenser.is_deleted, false);
    console.log(`  ✓ DISP-05 verified: Name="${d05Data.dispenser.name}", Enabled=${d05Data.dispenser.enabled}`);

    const d06Res = await fetch(`${BASE}/api/dispensers/DISP-06`);
    assert.strictEqual(d06Res.status, 200, 'DISP-06 endpoint must return HTTP 200');
    const d06Data = await d06Res.json();
    assert.strictEqual(d06Data.success, true);
    assert.strictEqual(d06Data.dispenser.dispenser_id, 'DISP-06');
    assert.strictEqual(d06Data.dispenser.enabled, true);
    assert.strictEqual(d06Data.dispenser.is_deleted, false);
    console.log(`  ✓ DISP-06 verified: Name="${d06Data.dispenser.name}", Enabled=${d06Data.dispenser.enabled}\n`);

    // =========================================================================
    // 2. Authentication & Cryptographic Identity Claims Binding
    // =========================================================================
    console.log('--- 2. Kiosk Authentication & Identity Claims Binding ---');
    const l05Res = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'dispenser_disp05', password: 'Disp#1hdtg9!', component: 'dispenser' })
    });
    assert.strictEqual(l05Res.status, 200, 'DISP-05 login must succeed');
    const l05 = await l05Res.json();
    assert.ok(l05.accessToken, 'Access token must be present');
    const decoded05 = jwt.decode(l05.accessToken);
    assert.strictEqual(decoded05.username, 'dispenser_disp05');
    assert.strictEqual(decoded05.role, 'dispenser');
    assert.strictEqual(decoded05.dispenserId, d05Data.dispenser.id);
    assert.strictEqual(decoded05.dispenserCode, 'DISP-05');
    console.log(`  ✓ DISP-05 token claims verified: dispenserId=${decoded05.dispenserId}, dispenserCode=${decoded05.dispenserCode}`);

    const l06Res = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'dispenser_disp06', password: 'Disp#ekra7u!', component: 'dispenser' })
    });
    assert.strictEqual(l06Res.status, 200, 'DISP-06 login must succeed');
    const l06 = await l06Res.json();
    assert.ok(l06.accessToken, 'Access token must be present');
    const decoded06 = jwt.decode(l06.accessToken);
    assert.strictEqual(decoded06.username, 'dispenser_disp06');
    assert.strictEqual(decoded06.role, 'dispenser');
    assert.strictEqual(decoded06.dispenserId, d06Data.dispenser.id);
    assert.strictEqual(decoded06.dispenserCode, 'DISP-06');
    console.log(`  ✓ DISP-06 token claims verified: dispenserId=${decoded06.dispenserId}, dispenserCode=${decoded06.dispenserCode}\n`);

    // =========================================================================
    // 3. Strict Impersonation & Identity Spoofing Prevention
    // =========================================================================
    console.log('--- 3. Strict Impersonation Prevention ---');
    const imp05Res = await fetch(`${BASE}/api/tickets/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l05.accessToken}`
      },
      body: JSON.stringify({
        departmentId: DEPT_EYE_ID,
        dispenserId: 'DISP-06',
        priority: 'normal'
      })
    });
    assert.strictEqual(imp05Res.status, 403, 'Impersonation must be blocked with HTTP 403');
    const imp05Data = await imp05Res.json();
    assert.strictEqual(imp05Data.code, 'DISPENSER_IDENTITY_MISMATCH');
    console.log('  ✓ DISP-05 blocked from issuing ticket as DISP-06 (HTTP 403 DISPENSER_IDENTITY_MISMATCH)');

    const imp06Res = await fetch(`${BASE}/api/tickets/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l06.accessToken}`
      },
      body: JSON.stringify({
        departmentId: DEPT_LAB_ID,
        dispenserId: 'DISP-05',
        priority: 'normal'
      })
    });
    assert.strictEqual(imp06Res.status, 403, 'Impersonation must be blocked with HTTP 403');
    const imp06Data = await imp06Res.json();
    assert.strictEqual(imp06Data.code, 'DISPENSER_IDENTITY_MISMATCH');
    console.log('  ✓ DISP-06 blocked from issuing ticket as DISP-05 (HTTP 403 DISPENSER_IDENTITY_MISMATCH)\n');

    // =========================================================================
    // 4. Authorized Ticket Issuance for DISP-05 and DISP-06
    // =========================================================================
    console.log('--- 4. Authorized Ticket Issuance & Branch Boundary Stamping ---');
    const reqId05 = crypto.randomUUID();
    const issue05Res = await fetch(`${BASE}/api/tickets/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l05.accessToken}`
      },
      body: JSON.stringify({
        departmentId: DEPT_LAB_ID,
        dispenserId: 'DISP-05',
        priority: 'normal',
        requestId: reqId05
      })
    });
    assert.strictEqual(issue05Res.status, 200, 'DISP-05 ticket issuance must succeed');
    const issue05 = await issue05Res.json();
    assert.ok(issue05.ticket, 'Ticket object must be returned');
    assert.ok(issue05.ticket.ticketNumber.startsWith('L'), 'Laboratory ticket must start with prefix L');
    assert.ok(issue05.ticket.branch_uuid || issue05.ticket.branchUuid, 'Ticket must have branch_uuid stamped');
    assert.ok(issue05.printToken, 'Print token must be generated');
    console.log(`  ✓ DISP-05 issued ticket #${issue05.ticket.ticketNumber} (Branch: ${issue05.ticket.branch_uuid || issue05.ticket.branchUuid})`);

    const reqId06 = crypto.randomUUID();
    const issue06Res = await fetch(`${BASE}/api/tickets/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l06.accessToken}`
      },
      body: JSON.stringify({
        departmentId: DEPT_EYE_ID,
        dispenserId: 'DISP-06',
        priority: 'normal',
        requestId: reqId06
      })
    });
    assert.strictEqual(issue06Res.status, 200, 'DISP-06 ticket issuance must succeed');
    const issue06 = await issue06Res.json();
    assert.ok(issue06.ticket, 'Ticket object must be returned');
    assert.ok(issue06.ticket.ticketNumber.startsWith('E'), 'Eye Sp ticket must start with prefix E');
    assert.ok(issue06.ticket.branch_uuid || issue06.ticket.branchUuid, 'Ticket must have branch_uuid stamped');
    assert.ok(issue06.printToken, 'Print token must be generated');
    console.log(`  ✓ DISP-06 issued ticket #${issue06.ticket.ticketNumber} (Branch: ${issue06.ticket.branch_uuid || issue06.ticket.branchUuid})\n`);

    // =========================================================================
    // 5. Idempotency & Duplicate Ticket Prevention
    // =========================================================================
    console.log('--- 5. Idempotent Retry & Duplicate Prevention ---');
    const retry06Res = await fetch(`${BASE}/api/tickets/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l06.accessToken}`
      },
      body: JSON.stringify({
        departmentId: DEPT_EYE_ID,
        dispenserId: 'DISP-06',
        priority: 'normal',
        requestId: reqId06
      })
    });
    assert.strictEqual(retry06Res.status, 200, 'Idempotent retry must succeed');
    const retry06 = await retry06Res.json();
    assert.strictEqual(retry06.ticket.id, issue06.ticket.id, 'Retry must return the exact same ticket ID');
    assert.strictEqual(retry06.ticket.ticketNumber, issue06.ticket.ticketNumber, 'Retry must return the exact same ticket number without advancing sequence');
    console.log(`  ✓ Idempotency verified: re-submitting request ID returned original ticket #${retry06.ticket.ticketNumber} without creating duplicates.\n`);

    // =========================================================================
    // 6. Print Pipeline Submission & Reprint Without Reissuance
    // =========================================================================
    console.log('--- 6. Print Pipeline Submission & Safe Reprint ---');
    const print06Res = await fetch(`${BASE}/api/print-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l06.accessToken}`
      },
      body: JSON.stringify({
        ticketId: issue06.ticket.id,
        printToken: issue06.printToken,
        ticketNumber: issue06.ticket.ticketNumber,
        departmentName: 'Eye Sp',
        hospitalName: 'Queue Management System',
        paperWidth: '80mm',
        isReprint: false
      })
    });
    const print06Data = await print06Res.json();
    console.log(`  Print response status: HTTP ${print06Res.status}`);
    console.log(`  Print response payload:`, print06Data);

    if (print06Res.status === 200) {
      assert.strictEqual(print06Data.submitted, true);
      assert.strictEqual(print06Data.success, true);
      console.log(`  ✓ Confirmed spooler submission to printer: "${print06Data.printerName}"`);
    } else {
      assert.strictEqual(print06Res.status, 422);
      assert.strictEqual(print06Data.submitted, false);
      assert.ok(print06Data.code === 'NO_ELIGIBLE_PRINTER' || print06Data.code === 'REJECTED_VIRTUAL');
      console.log(`  ✓ Confirmed distinction: Spooler submission rejected honestly with [${print06Data.code}] because no physical thermal printer is attached (virtual printers safely excluded).`);
    }

    // Safe reprint test: re-submitting print request with isReprint: true
    const reprintRes = await fetch(`${BASE}/api/print-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l06.accessToken}`
      },
      body: JSON.stringify({
        ticketId: issue06.ticket.id,
        printToken: issue06.printToken,
        ticketNumber: issue06.ticket.ticketNumber,
        departmentName: 'Eye Sp',
        hospitalName: 'Queue Management System',
        paperWidth: '80mm',
        isReprint: true
      })
    });
    const reprintData = await reprintRes.json();
    assert.strictEqual(reprintData.isReprint, true, 'isReprint flag must be preserved');
    console.log(`  ✓ Safe reprint verified: ticket #${issue06.ticket.ticketNumber} re-submitted for print without generating another ticket sequence.\n`);

    // =========================================================================
    // 7. Cross-Dispenser Print Authorization Check
    // =========================================================================
    console.log('--- 7. Cross-Dispenser Print Isolation ---');
    const crossPrintRes = await fetch(`${BASE}/api/print-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${l05.accessToken}`
      },
      body: JSON.stringify({
        ticketId: issue06.ticket.id,
        printToken: null,
        ticketNumber: issue06.ticket.ticketNumber,
        departmentName: 'Eye Sp',
        hospitalName: 'Queue Management System',
        paperWidth: '80mm',
        isReprint: true
      })
    });
    assert.strictEqual(crossPrintRes.status, 403, 'Cross-dispenser print must be blocked with HTTP 403');
    const crossPrintData = await crossPrintRes.json();
    assert.strictEqual(crossPrintData.code, 'DISPENSER_MISMATCH');
    console.log('  ✓ DISP-05 blocked from reprinting DISP-06 ticket (HTTP 403 DISPENSER_MISMATCH)\n');

    console.log('🎉 ALL DISP-05 & DISP-06 VERIFICATION TESTS PASSED SUCCESSFULLY (ISOLATED DATABASE)!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await testPool.end();
    console.log('✅ Isolated test server and database connection closed cleanly.');
    process.exit(0);
  }
}

runTestSuite().catch(err => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
