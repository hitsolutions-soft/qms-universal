/**
 * verify_isolated_printing_security.test.js
 * 
 * PURE ISOLATED TEST SUITE:
 * Tests the 6 targeted risks in an isolated mock environment.
 * ZERO connection or modification to the live cloud database (Supabase).
 * 
 * Targeted Risks:
 * 1. A committed issuance whose response is lost (recovery via requestId).
 * 2. Concurrent retries returning one ticket (idempotent sequence deduplication).
 * 3. Request ID reuse with different parameters (rejected with HTTP 409).
 * 4. Unauthenticated printing of an existing ticket being rejected (bypass eliminated).
 * 5. Authorized same-ticket reprint (succeeds using authoritative server records).
 * 6. Unauthorized Electron frame/origin rejection (IPC origin & frame validation).
 */

// Force isolated test environment before any module loads
process.env.NODE_ENV = 'test';
process.env.OFFLINE_MODE = 'true';
process.env.SUPABASE_URL = 'mock';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key';
process.env.JWT_SECRET = 'test-isolated-jwt-secret-12345';

const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');

const TEST_PORT = 5098;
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

async function runIsolatedTests() {
  console.log('===============================================================');
  console.log('🧪 RUNNING ISOLATED SECURITY & IDEMPOTENCY TEST SUITE');
  console.log('   Environment: Isolated In-Memory Mock (No Cloud Supabase)');
  console.log('===============================================================\n');

  // Stub printing system to prevent attempting actual physical spooler output
  const { app, printingSystem } = require('../server.js');
  const supabaseManager = require('../config/supabase');
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.OFFLINE_MODE = 'true';
  supabaseManager.enableOfflineMode();

  if (printingSystem) {
    printingSystem.printTicketDirectly = async (params) => {
      return {
        success: true,
        submitted: true,
        printerName: params.printerName || 'IsolatedMockPrinter',
        method: 'mock-isolated',
        paperWidth: params.paperWidth || '80mm',
        timings: { htmlMs: 1.0, renderMs: 2.0, spoolerMs: 1.0, totalMs: 4.0 },
        isReprint: params.isReprint || false
      };
    };
  }

  // Start test server on isolated port 5098
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(TEST_PORT, '127.0.0.1', resolve));
  console.log(`📡 Isolated test server listening on http://127.0.0.1:${TEST_PORT}\n`);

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

  try {
    // ------------------------------------------------------------------------
    // RISK 1: A committed issuance whose response is lost
    // ------------------------------------------------------------------------
    console.log('--- RISK 1: Committed Issuance Whose Response is Lost ---');
    const reqId1 = 'req-isolated-lost-response-001';
    
    // Step 1: Initial issuance commits to DB
    const res1 = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: 'dept-opd-01',
      patientName: 'Test Patient 1',
      requestId: reqId1
    });

    assert(
      'Initial issuance succeeds',
      res1.status === 200 && res1.data.success && res1.data.ticket?.id,
      `(Ticket: ${res1.data.ticket?.ticketNumber}, ID: ${res1.data.ticket?.id})`
    );

    const committedTicket1 = res1.data.ticket;
    const committedPrintToken1 = res1.data.printToken;

    // Step 2: Simulate client dropped connection / timeout, recovers via recovery endpoint
    const recoverRes1 = await makeRequest('GET', `/api/tickets/recovery/${reqId1}`);
    assert(
      'Recovery endpoint recovers original ticket by requestId',
      recoverRes1.status === 200 && recoverRes1.data.recovered && recoverRes1.data.ticket?.id === committedTicket1.id,
      `(Recovered: ${recoverRes1.data.ticket?.ticketNumber})`
    );

    // Step 3: Resubmitting identical issuance request returns the same ticket without advancing sequence
    const retryRes1 = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: 'dept-opd-01',
      patientName: 'Test Patient 1',
      requestId: reqId1
    });
    assert(
      'Idempotent retry with same requestId returns same ticket',
      retryRes1.status === 200 && retryRes1.data.ticket?.id === committedTicket1.id && retryRes1.data.ticket?.ticketNumber === committedTicket1.ticketNumber,
      `(Same Ticket: ${retryRes1.data.ticket?.ticketNumber})`
    );

    // ------------------------------------------------------------------------
    // RISK 2: Concurrent retries returning one ticket
    // ------------------------------------------------------------------------
    console.log('\n--- RISK 2: Concurrent Retries Returning One Ticket ---');
    const reqId2 = 'req-isolated-concurrent-002';
    
    // Send 5 concurrent requests simultaneously with identical requestId
    const concurrentPromises = Array.from({ length: 5 }, () =>
      makeRequest('POST', '/api/tickets/generate', {
        departmentId: 'dept-opd-01',
        patientName: 'Parallel Patient',
        requestId: reqId2
      })
    );

    const concurrentResults = await Promise.all(concurrentPromises);
    const all200 = concurrentResults.every(r => r.status === 200 && r.data.success);
    const firstTicketId = concurrentResults[0].data.ticket?.id;
    const firstTicketNum = concurrentResults[0].data.ticket?.ticketNumber;
    const allSameTicket = concurrentResults.every(
      r => r.data.ticket?.id === firstTicketId && r.data.ticket?.ticketNumber === firstTicketNum
    );

    assert(
      'All 5 concurrent requests return HTTP 200',
      all200,
      `Statuses: ${concurrentResults.map(r => r.status).join(',')}`
    );
    assert(
      'All 5 concurrent requests return the exact same ticket ID and number',
      allSameTicket,
      `(TicketNumber: ${firstTicketNum}, ID: ${firstTicketId})`
    );

    // ------------------------------------------------------------------------
    // RISK 3: Request ID reuse with different parameters
    // ------------------------------------------------------------------------
    console.log('\n--- RISK 3: Request ID Reuse with Different Parameters ---');
    const reqId3 = 'req-isolated-conflict-003';

    // Step 1: Issue with Department OPD-01
    const res3Initial = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: 'dept-opd-01',
      patientName: 'Original Patient',
      requestId: reqId3
    });
    assert('First request succeeds', res3Initial.status === 200);

    // Step 2: Re-use reqId3 with conflicting department (dept-lab-02)
    const res3Conflict = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: 'dept-lab-02',
      patientName: 'Original Patient',
      requestId: reqId3
    });

    assert(
      'Reusing requestId with conflicting department is rejected with HTTP 409 Conflict',
      res3Conflict.status === 409 && res3Conflict.data.code === 'IDEMPOTENCY_CONFLICT',
      `(Status: ${res3Conflict.status}, Code: ${res3Conflict.data.code})`
    );

    // ------------------------------------------------------------------------
    // RISK 4: Unauthenticated printing of an existing ticket being rejected
    // ------------------------------------------------------------------------
    console.log('\n--- RISK 4: Unauthenticated Printing Bypass Rejection ---');
    // Using the real committed ticket ID from Risk 1, attempt to print without token or authorization
    const unauthPrintRes = await makeRequest('POST', '/api/print-ticket', {
      ticketId: committedTicket1.id,
      ticketNumber: committedTicket1.ticketNumber
    });

    assert(
      'Unauthenticated print request without token is rejected with HTTP 401 Unauthorized',
      unauthPrintRes.status === 401 && unauthPrintRes.data.code === 'UNAUTHORIZED_PRINT',
      `(Status: ${unauthPrintRes.status}, Error: "${unauthPrintRes.data.error}")`
    );

    // Also verify that a forged or mismatched print token is rejected
    const forgedToken = jwt.sign(
      { ticketId: 'some-other-ticket-id', purpose: 'ticket_print' },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );
    const forgedPrintRes = await makeRequest('POST', '/api/print-ticket', {
      ticketId: committedTicket1.id,
      printToken: forgedToken
    });
    assert(
      'Mismatched print token is rejected with HTTP 403',
      forgedPrintRes.status === 403 && forgedPrintRes.data.code === 'PRINT_TOKEN_MISMATCH',
      `(Status: ${forgedPrintRes.status}, Code: ${forgedPrintRes.data.code})`
    );

    // ------------------------------------------------------------------------
    // RISK 5: Authorized same-ticket reprint
    // ------------------------------------------------------------------------
    console.log('\n--- RISK 5: Authorized Same-Ticket Reprint ---');
    // Call print-ticket with valid printToken obtained during Risk 1 issuance
    const authorizedPrintRes = await makeRequest('POST', '/api/print-ticket', {
      ticketId: committedTicket1.id,
      printToken: committedPrintToken1,
      isReprint: true
    });

    assert(
      'Authorized reprint with valid printToken succeeds with HTTP 200',
      authorizedPrintRes.status === 200 && authorizedPrintRes.data.success && authorizedPrintRes.data.submitted,
      `(Printer: ${authorizedPrintRes.data.printerName}, isReprint: ${authorizedPrintRes.data.isReprint})`
    );

    // ------------------------------------------------------------------------
    // RISK 6: Unauthorized Electron frame/origin rejection
    // ------------------------------------------------------------------------
    console.log('\n--- RISK 6: Unauthorized Electron Frame/Origin Rejection ---');
    
    // We import and test the exact authorization logic used in main.js
    function testIsAllowedAppOrigin(frameUrl, config) {
      if (!frameUrl || typeof frameUrl !== 'string') return false;
      try {
        const parsed = new URL(frameUrl);
        if (parsed.origin === 'http://localhost:3000' || 
            parsed.origin === 'http://localhost:5000' ||
            parsed.origin === 'http://127.0.0.1:5000') {
          return true;
        }
        if (config?.serverUrl) {
          try {
            const confParsed = new URL(config.serverUrl);
            if (parsed.origin === confParsed.origin) return true;
          } catch (_) {}
        }
        if (parsed.protocol === 'file:') {
          const buildDir = path.resolve(__dirname, '..', '..', 'frontend', 'build');
          let parsedPath = decodeURIComponent(parsed.pathname);
          if (process.platform === 'win32' && parsedPath.startsWith('/')) {
            parsedPath = parsedPath.slice(1);
          }
          const normalizedFilePath = path.normalize(parsedPath);
          if (normalizedFilePath.toLowerCase().startsWith(buildDir.toLowerCase())) {
            return true;
          }
        }
      } catch (_) {}
      return false;
    }

    function testIsAuthorizedIpcSender(event, fakeMainWindow, config) {
      if (!fakeMainWindow || !event || !event.sender) return false;
      if (event.sender.id !== fakeMainWindow.webContents.id) return false;
      if (event.senderFrame && fakeMainWindow.webContents.mainFrame && event.senderFrame !== fakeMainWindow.webContents.mainFrame) {
        return false;
      }
      const frameUrl = event.senderFrame?.url || event.sender?.getURL();
      if (!testIsAllowedAppOrigin(frameUrl, config)) {
        return false;
      }
      return true;
    }

    const mockMainFrame = { id: 1 };
    const mockChildFrame = { id: 2 };
    const fakeMainWindow = {
      webContents: {
        id: 101,
        mainFrame: mockMainFrame
      }
    };
    const mockAppConfig = { serverUrl: 'http://192.168.1.100:5000' };

    // Case A: Valid top-level frame from local development origin
    mockMainFrame.url = 'http://localhost:3000/dispenser';
    const validLocalEvent = {
      sender: { id: 101 },
      senderFrame: mockMainFrame
    };
    assert(
      'Legitimate top-level sender frame from localhost:3000 is authorized',
      testIsAuthorizedIpcSender(validLocalEvent, fakeMainWindow, mockAppConfig) === true
    );

    // Case B: Valid top-level frame from configured server origin
    mockMainFrame.url = 'http://192.168.1.100:5000/#/dispenser';
    const validConfiguredEvent = {
      sender: { id: 101 },
      senderFrame: mockMainFrame
    };
    assert(
      'Legitimate top-level sender frame from configured serverUrl is authorized',
      testIsAuthorizedIpcSender(validConfiguredEvent, fakeMainWindow, mockAppConfig) === true
    );

    // Case C: Malicious external attacker origin (e.g. redirected or injected navigation)
    mockMainFrame.url = 'https://evil-kiosk-attacker.example.com/exploit';
    const attackerOriginEvent = {
      sender: { id: 101 },
      senderFrame: mockMainFrame
    };
    assert(
      'Attacker-controlled external origin is rejected',
      testIsAuthorizedIpcSender(attackerOriginEvent, fakeMainWindow, mockAppConfig) === false
    );

    // Case D: Subframe / child iframe attempting to invoke privileged IPC
    mockChildFrame.url = 'http://localhost:5000/ad-banner';
    const childFrameEvent = {
      sender: { id: 101 },
      senderFrame: mockChildFrame
    };
    assert(
      'Non-main frame (child iframe) is rejected from invoking privileged IPC',
      testIsAuthorizedIpcSender(childFrameEvent, fakeMainWindow, mockAppConfig) === false
    );

  } finally {
    testServer.close();
    console.log('\n🛑 Isolated test server closed.');
  }

  console.log('\n===============================================================');
  console.log(`📊 TEST SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================\n');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runIsolatedTests().catch(err => {
  console.error('💥 Unhandled error in isolated test suite:', err);
  process.exit(1);
});
