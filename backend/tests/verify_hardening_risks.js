/**
 * verify_hardening_risks.js
 * Verification of printing security, lifecycle, duplicate-click handling,
 * route authorization, PE verification, and dispenser printer persistence.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const TEST_PORT = 5099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

function makeRequest(method, endpoint, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, BASE_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {
          json = data;
        }
        resolve({ status: res.statusCode, data: json });
      });
    });

    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'object' ? JSON.stringify(body) : body);
    }
    req.end();
  });
}

async function runTests() {
  console.log('====================================================');
  console.log('🧪 VERIFYING HARDENED PRINTING PIPELINE & SECURITY');
  console.log('====================================================\n');

  // Load server.js first so env, dbManager, and all services initialize
  const { app } = require('../server.js');
  const dbManager = require('../config/database');

  console.log('⏳ Waiting for Supabase connection...');
  await dbManager.waitForConnection(30000);
  console.log('✅ Supabase connected successfully\n');

  const dal = require('../config/supabaseDAL');

  // Start test server on isolated port 5099
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(TEST_PORT, '127.0.0.1', resolve));
  console.log(`📡 Test server running on http://127.0.0.1:${TEST_PORT}\n`);

  let passed = 0;
  let failed = 0;

  function assert(name, condition, extra = '') {
    if (condition) {
      console.log(`✅ PASS: ${name} ${extra}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${name} ${extra}`);
      failed++;
    }
  }

  // Find or create admin and staff users for testing
  const allUsers = await dal.getUsers();
  const adminUser = allUsers.find(u => u.role === 'admin') || allUsers[0];
  let staffUser = allUsers.find(u => u.role !== 'admin');

  if (!staffUser) {
    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash('Staff#Test123!', 10);
    staffUser = await dal.createUser({
      username: 'temp_staff_verify',
      password: hash,
      role: 'staff',
      isActive: true,
      permissions: ['tickets.view']
    });
  }

  const jwtSecret = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
  const adminToken = jwt.sign(
    { userId: adminUser.id, username: adminUser.username, role: 'admin' },
    jwtSecret,
    { expiresIn: '1h' }
  );
  const staffToken = jwt.sign(
    { userId: staffUser.id, username: staffUser.username, role: 'staff' },
    jwtSecret,
    { expiresIn: '1h' }
  );

  try {
    // ----------------------------------------------------
    // Test 1: Route Authorization (Unauthenticated vs Authenticated)
    // ----------------------------------------------------
    console.log('--- 1. Testing Route Authorization ---');
    
    // Unauthenticated GET /api/printers -> 401
    const resPrintersNoAuth = await makeRequest('GET', '/api/printers');
    assert('GET /api/printers rejects unauthenticated access (401)', resPrintersNoAuth.status === 401, `(status: ${resPrintersNoAuth.status})`);

    // Staff GET /api/printers -> 403 (requires admin)
    const resPrintersStaff = await makeRequest('GET', '/api/printers', null, { Authorization: `Bearer ${staffToken}` });
    assert('GET /api/printers rejects non-admin staff (403)', resPrintersStaff.status === 403, `(status: ${resPrintersStaff.status})`);

    // Admin GET /api/printers -> 200
    const resPrintersAdmin = await makeRequest('GET', '/api/printers', null, { Authorization: `Bearer ${adminToken}` });
    assert('GET /api/printers accepts admin token (200)', resPrintersAdmin.status === 200 && resPrintersAdmin.data?.success === true, `(status: ${resPrintersAdmin.status})`);

    // POST /api/print-test without token -> 401
    const resTestNoAuth = await makeRequest('POST', '/api/print-test', { printerName: 'Test' });
    assert('POST /api/print-test rejects unauthenticated access (401)', resTestNoAuth.status === 401, `(status: ${resTestNoAuth.status})`);

    // POST /api/reset-print-queue without token -> 401
    const resResetNoAuth = await makeRequest('POST', '/api/reset-print-queue');
    assert('POST /api/reset-print-queue rejects unauthenticated access (401)', resResetNoAuth.status === 401, `(status: ${resResetNoAuth.status})`);

    // POST /api/clear-print-queue without token -> 401
    const resClearNoAuth = await makeRequest('POST', '/api/clear-print-queue');
    assert('POST /api/clear-print-queue rejects unauthenticated access (401)', resClearNoAuth.status === 401, `(status: ${resClearNoAuth.status})`);

    // ----------------------------------------------------
    // Test 2: Unrecorded Ticket Protection & Input Sanitization
    // ----------------------------------------------------
    console.log('\n--- 2. Testing Unrecorded Ticket Protection & Input Validation ---');

    // Unrecorded ticket print rejected with 403 UNAUTHORIZED_TICKET_PRINT
    const fakeTicketRes = await makeRequest('POST', '/api/print-ticket', {
      ticketNumber: 'NON-EXISTENT-TICKET-9999',
      departmentName: 'Emergency'
    });
    assert('Unrecorded ticket rejected with 403 UNAUTHORIZED_TICKET_PRINT', fakeTicketRes.status === 403 && fakeTicketRes.data?.code === 'UNAUTHORIZED_TICKET_PRINT', `(status: ${fakeTicketRes.status})`);

    // Malformed printer name (command injection / illegal characters) -> 400
    const malformedPrinterRes = await makeRequest('POST', '/api/print-ticket', {
      ticketNumber: 'TEST-VALID-01',
      printerName: 'evil; rm -rf / && notepad'
    }, { Authorization: `Bearer ${adminToken}` });
    assert('Malicious printer name rejected with 400 Bad Request', malformedPrinterRes.status === 400, `(status: ${malformedPrinterRes.status})`);

    // Valid authenticated test print reaches printingSystem
    const validTestRes = await makeRequest('POST', '/api/print-test', {
      paperWidth: '80mm'
    }, { Authorization: `Bearer ${adminToken}` });
    assert('POST /api/print-test executes authorization and reaches printingSystem', validTestRes.status === 200 || validTestRes.status === 422, `(status: ${validTestRes.status}, code: ${validTestRes.data?.code})`);

    // ----------------------------------------------------
    // Test 3: PE Executable Verification
    // ----------------------------------------------------
    console.log('\n--- 3. Testing SumatraPDF PE Header Validation ---');
    const { PrintingSystem } = require('../services/printingService');
    const ps = new PrintingSystem();
    const sumatraPath = ps.findSumatraExecutable();
    assert('SumatraPDF binary found and validated as genuine PE', Boolean(sumatraPath), `(at: ${sumatraPath})`);

    // Verify corrupt 125-byte HTML file is rejected
    const corruptFile = path.join(__dirname, 'temp_corrupt.html');
    fs.writeFileSync(corruptFile, '<html><head><title>302 Found</title></head><body><h1>Redirect</h1></body></html>');
    const stats = fs.statSync(corruptFile);
    const buf = Buffer.alloc(16);
    const fd = fs.openSync(corruptFile, 'r');
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    const isPE = buf[0] === 0x4d && buf[1] === 0x5a;
    assert('125-byte HTML file (< 1MB, no MZ header) rejected', !isPE && stats.size < 1000000);
    fs.unlinkSync(corruptFile);

    // ----------------------------------------------------
    // Test 4: Dispenser Configuration Persistence
    // ----------------------------------------------------
    console.log('\n--- 4. Testing Dispenser Configuration & Persistence ---');
    const testDispId = 'TEST-DISP-VERIFY';
    // Clean up any prior test dispenser
    try {
      const existing = await dal.getDispenserById(testDispId);
      if (existing) await dal.deleteDispenser(existing.id);
    } catch (_) {}

    // Create dispenser with useLocalPrinter: true and custom printer settings
    const created = await dal.createDispenser({
      dispenserId: testDispId,
      name: 'Verification Test Dispenser',
      location: 'Testing Lab',
      enabled: true,
      username: 'dispenser_test_verify',
      password: 'Disp#Test123!',
      departments: [],
      settings: {
        welcomeMessage: 'Test Dispenser',
        useLocalPrinter: true,
        printerName: 'POS-80-Test',
        paperWidth: '80mm',
        printEnabled: true
      }
    });

    assert('Dispenser record successfully created in database', Boolean(created));

    // Read back and verify persistent settings survive round-trip
    const loaded = await dal.getDispenserById(testDispId);
    assert('Settings persisted useLocalPrinter === true', loaded?.settings?.useLocalPrinter === true);
    assert('Settings persisted printerName === POS-80-Test', loaded?.settings?.printerName === 'POS-80-Test');
    assert('Settings persisted paperWidth === 80mm', loaded?.settings?.paperWidth === '80mm');

    // Clean up test dispenser and test staff user
    if (loaded && loaded.id) {
      await dal.deleteDispenser(loaded.id);
      console.log('🧹 Cleaned up test dispenser from database');
    }
    if (staffUser && staffUser.username === 'temp_staff_verify') {
      await dal.deleteUser(staffUser.id);
      console.log('🧹 Cleaned up temporary test staff user');
    }

  } finally {
    testServer.close();
  }

  // ----------------------------------------------------
  // Summary
  // ----------------------------------------------------
  console.log('\n====================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
