const http = require('http');
const path = require('path');
let io = null;
try {
  io = require(path.join(__dirname, '..', 'frontend', 'node_modules', 'socket.io-client'));
} catch (e) {
  try {
    io = require('socket.io-client');
  } catch (e2) {
    // Socket.IO optional
  }
}

const API_BASE = 'http://localhost:5000/api';
const SOCKET_URL = 'http://localhost:5000';

function request(path, options = {}, postData = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(API_BASE + path);
    const reqOptions = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    };

    const req = http.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve({ status: res.statusCode, data: parsed });
        } catch (e) {
          resolve({ status: res.statusCode, raw: body });
        }
      });
    });

    req.on('error', reject);
    if (postData) {
      req.write(JSON.stringify(postData));
    }
    req.end();
  });
}

async function runComprehensiveDispenserSuite() {
  console.log('========================================================================');
  console.log('🧪 COMPREHENSIVE TICKET DISPENSER ARCHITECTURE AUTOMATED TEST SUITE');
  console.log('========================================================================\n');

  let testCount = 0;
  let passCount = 0;

  function assert(condition, message) {
    testCount++;
    if (condition) {
      passCount++;
      console.log(`✅ [PASS ${passCount}] ${message}`);
    } else {
      console.error(`❌ [FAIL] ${message}`);
    }
  }

  let socket = null;
  const socketEventsReceived = [];

  try {
    // 0. Setup Socket.IO listener for real-time broadcast verification
    const socketConnector = typeof io === 'function' ? io : (io?.io || io?.connect);
    if (socketConnector) {
      socket = socketConnector(SOCKET_URL, { reconnection: false, timeout: 5000 });
      await new Promise((resolve) => {
        socket.on('connect', () => {
          console.log('🔌 Socket.IO connected for live event broadcast audit');
          resolve();
        });
        socket.on('connect_error', () => {
          console.warn('⚠️ Socket.IO connect error (will continue HTTP tests)');
          resolve();
        });
      });

      socket.on('ticket-generated', (data) => socketEventsReceived.push({ event: 'ticket-generated', data }));
      socket.on('new-ticket', (data) => socketEventsReceived.push({ event: 'new-ticket', data }));
      socket.on('queue-count-updated', (data) => socketEventsReceived.push({ event: 'queue-count-updated', data }));
      socket.on('dispenser-status-updated', (data) => socketEventsReceived.push({ event: 'dispenser-status-updated', data }));
    } else {
      console.log('ℹ️ Socket.IO client not loaded, skipping socket listeners');
    }

    // ==========================================
    // TEST GROUP 1: Health & Departments Setup
    // ==========================================
    console.log('\n--- TEST GROUP 1: System Health & Multi-Department Setup ---');
    const health = await request('/health');
    assert(health.status === 200 && health.data?.database === 'Connected', 'Central backend and MongoDB are connected and healthy');

    const deptsRes = await request('/departments');
    assert(deptsRes.status === 200 && Array.isArray(deptsRes.data) && deptsRes.data.length >= 1, `Found ${deptsRes.data.length} active departments in central database`);

    const dept1 = deptsRes.data[0];
    const dept2 = deptsRes.data[1] || dept1;
    console.log(`   Dept 1: ${dept1.name} (Prefix: ${dept1.prefix || 'A'}, ID: ${dept1._id})`);
    if (deptsRes.data.length > 1) {
      console.log(`   Dept 2: ${dept2.name} (Prefix: ${dept2.prefix || 'B'}, ID: ${dept2._id})`);
    }

    // ==========================================
    // TEST GROUP 2: Single & Multi-Dispenser Creation
    // ==========================================
    console.log('\n--- TEST GROUP 2: Multi-Dispenser Creation & Configuration ---');
    
    // Auto ID generator
    const genIdRes = await request('/dispensers/generate-id');
    assert(genIdRes.status === 200 && genIdRes.data.success && genIdRes.data.dispenserId, `Auto Dispenser ID generation works: ${genIdRes.data?.dispenserId}`);

    // Create Dispenser A
    const dispAData = {
      dispenserId: 'DISP-KIOSK-A',
      name: 'Main Lobby Kiosk A',
      location: 'Ground Floor Lobby',
      departments: [dept1._id],
      enabled: true,
      username: 'disp_kiosk_a',
      password: 'DispPassword#1',
      settings: {
        welcomeMessage: 'Welcome to Main Lobby Kiosk',
        printEnabled: true,
        autoPrint: true
      }
    };
    const createA = await request('/dispensers', { method: 'POST' }, dispAData);
    assert(createA.status === 201 && createA.data.success, 'Dispenser A created with credentials and settings');
    assert(createA.data.dispenser?.deviceLink?.includes('/#/dispenser/DISP-KIOSK-A'), `Dispenser A URL correctly generated: ${createA.data.dispenser?.deviceLink}`);
    assert(!createA.data.dispenser?.deviceLink?.includes('undefined'), 'Dispenser A URL has valid IP/host and port');

    // Create Dispenser B
    const dispBData = {
      dispenserId: 'DISP-KIOSK-B',
      name: 'Emergency Kiosk B',
      location: 'ER Waiting Area',
      departments: [dept2._id],
      enabled: true,
      username: 'disp_kiosk_b',
      password: 'DispPassword#2',
      settings: {
        welcomeMessage: 'Emergency Fast-Track Dispenser',
        printEnabled: true
      }
    };
    const createB = await request('/dispensers', { method: 'POST' }, dispBData);
    assert(createB.status === 201 && createB.data.success, 'Dispenser B created with distinct ID and departments');

    // Get All Dispensers
    const allDispensers = await request('/dispensers');
    assert(allDispensers.status === 200 && allDispensers.data.dispensers.length >= 2, `Retrieved ${allDispensers.data.dispensers.length} dispensers from central server`);

    // ==========================================
    // TEST GROUP 3: Authentication & Credentials Regeneration
    // ==========================================
    console.log('\n--- TEST GROUP 3: Dispenser Authentication & Credentials ---');
    
    // Login with Dispenser A credentials
    const loginA = await request('/auth/login', { method: 'POST' }, {
      username: 'disp_kiosk_a',
      password: 'DispPassword#1',
      component: 'dispenser'
    });
    assert(loginA.status === 200 && loginA.data.success && loginA.data.user?.role === 'dispenser', 'Authentication succeeds for Dispenser A user');
    assert(loginA.data.redirectPath?.includes('DISP-KIOSK-A'), `Login redirects to intended dispenser route: ${loginA.data.redirectPath}`);

    // Regenerate credentials for Dispenser A
    const regenRes = await request(`/dispensers/${createA.data.dispenser._id}/regenerate-credentials`, { method: 'POST' });
    assert(regenRes.status === 200 && regenRes.data.success && regenRes.data.password, `Credentials regenerated successfully. New Password: ${regenRes.data.password}`);

    // Login with Old Password should FAIL
    const oldLogin = await request('/auth/login', { method: 'POST' }, {
      username: 'disp_kiosk_a',
      password: 'DispPassword#1',
      component: 'dispenser'
    });
    assert(oldLogin.status === 401, 'Login with old password correctly rejected (HTTP 401)');

    // Login with New Password should SUCCEED
    const newLogin = await request('/auth/login', { method: 'POST' }, {
      username: 'disp_kiosk_a',
      password: regenRes.data.password,
      component: 'dispenser'
    });
    assert(newLogin.status === 200 && newLogin.data.success, 'Login with newly regenerated password succeeds');

    // ==========================================
    // TEST GROUP 4: Central Ticket Generation & Real-time Socket.IO
    // ==========================================
    console.log('\n--- TEST GROUP 4: Central Atomic Ticket Generation & Real-time Broadcast ---');

    socketEventsReceived.length = 0; // Clear events

    const ticketA1 = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: dept1._id,
      dispenserId: 'DISP-KIOSK-A'
    });
    assert(ticketA1.status === 200 && ticketA1.data.success && ticketA1.data.ticket?.ticketNumber, `Ticket generated from Dispenser A: ${ticketA1.data.ticket?.ticketNumber}`);

    // Wait 300ms for socket broadcast delivery
    await new Promise(r => setTimeout(r, 300));
    const ticketGenEvent = socketEventsReceived.find(e => e.event === 'ticket-generated');
    assert(Boolean(ticketGenEvent), 'Socket.IO immediately received "ticket-generated" broadcast event');
    const queueCountEvent = socketEventsReceived.find(e => e.event === 'queue-count-updated');
    assert(Boolean(queueCountEvent), 'Socket.IO immediately received "queue-count-updated" broadcast event');

    // ==========================================
    // TEST GROUP 5: High-Concurrency Simultaneous Ticket Generation
    // ==========================================
    console.log('\n--- TEST GROUP 5: High-Concurrency Simultaneous Ticket Generation ---');
    console.log('   Simultaneously issuing 10 tickets across multiple dispensers concurrently...');

    const concurrentRequests = [];
    for (let i = 0; i < 10; i++) {
      const targetDisp = i % 2 === 0 ? 'DISP-KIOSK-A' : 'DISP-KIOSK-B';
      const targetDept = i % 2 === 0 ? dept1._id : dept2._id;
      concurrentRequests.push(request('/tickets/generate', { method: 'POST' }, {
        departmentId: targetDept,
        dispenserId: targetDisp
      }));
    }

    const concurrentResults = await Promise.all(concurrentRequests);
    const generatedTicketNumbers = concurrentResults.map(r => r.data?.ticket?.ticketNumber).filter(Boolean);

    assert(generatedTicketNumbers.length === 10, `All 10 concurrent requests generated valid tickets (${generatedTicketNumbers.join(', ')})`);

    // Verify all ticket numbers are strictly UNIQUE
    const uniqueSet = new Set(generatedTicketNumbers);
    assert(uniqueSet.size === 10, 'All 10 concurrently generated ticket numbers are strictly unique with zero collisions');

    // ==========================================
    // TEST GROUP 6: Disabled Dispenser Enforcement
    // ==========================================
    console.log('\n--- TEST GROUP 6: Dispenser Disable / Enable Enforcement ---');

    // Disable Dispenser A
    const disableA = await request('/dispensers/DISP-KIOSK-A/toggle', { method: 'PATCH' }, { enabled: false });
    assert(disableA.status === 200 && disableA.data.enabled === false, 'Dispenser A disabled by administrator');

    // Ticket generation MUST BE BLOCKED
    const blockedTicket = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: dept1._id,
      dispenserId: 'DISP-KIOSK-A'
    });
    assert(blockedTicket.status === 403 && blockedTicket.data.dispenserDisabled === true, 'Ticket generation on disabled dispenser correctly BLOCKED with HTTP 403');

    // Login for disabled dispenser MUST ALSO BE BLOCKED
    const blockedLogin = await request('/auth/login', { method: 'POST' }, {
      username: 'disp_kiosk_a',
      password: regenRes.data.password,
      component: 'dispenser'
    });
    assert(blockedLogin.status === 403, 'Login for disabled dispenser correctly BLOCKED with HTTP 403 Access Denied');

    // Re-enable Dispenser A
    const enableA = await request('/dispensers/DISP-KIOSK-A/toggle', { method: 'PATCH' }, { enabled: true });
    assert(enableA.status === 200 && enableA.data.enabled === true, 'Dispenser A re-enabled successfully');

    // Ticket generation RESUMES
    const resumedTicket = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: dept1._id,
      dispenserId: 'DISP-KIOSK-A'
    });
    assert(resumedTicket.status === 200 && resumedTicket.data.success, `Ticket generation resumed after re-enabling: ${resumedTicket.data.ticket?.ticketNumber}`);

    // ==========================================
    // TEST GROUP 7: Data Persistence & Cleanup
    // ==========================================
    console.log('\n--- TEST GROUP 7: Persistence Verification & Clean Teardown ---');

    // Dispenser record contains all updated fields in MongoDB
    const verifyDisp = await request('/dispensers/DISP-KIOSK-A');
    assert(verifyDisp.status === 200 && verifyDisp.data.dispenser?.enabled === true && verifyDisp.data.dispenser?.username === 'disp_kiosk_a', 'Dispenser configuration fully persisted and verified in MongoDB');

    // Cleanup
    await request('/dispensers/DISP-KIOSK-A', { method: 'DELETE' });
    await request('/dispensers/DISP-KIOSK-B', { method: 'DELETE' });
    console.log('🧹 Cleaned up test dispenser devices from database.');

    if (socket) {
      socket.disconnect();
    }

    console.log('\n========================================================================');
    console.log(`📊 FINAL RESULT: ${passCount}/${testCount} TESTS PASSED`);
    console.log('========================================================================');

    if (passCount === testCount) {
      console.log('🎉 ALL TICKET DISPENSER ARCHITECTURE TESTS PASSED PERFECTLY!\n');
      process.exit(0);
    } else {
      console.error('❌ SOME TESTS FAILED\n');
      process.exit(1);
    }

  } catch (err) {
    console.error('❌ Test suite failed with uncaught exception:', err);
    if (socket) socket.disconnect();
    process.exit(1);
  }
}

runComprehensiveDispenserSuite();
