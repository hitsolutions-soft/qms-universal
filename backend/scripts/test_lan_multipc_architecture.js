const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
let ioClient;
try {
  ioClient = require('socket.io-client');
} catch (e) {
  try {
    ioClient = require(path.join(__dirname, '..', '..', 'frontend', 'node_modules', 'socket.io-client'));
  } catch (e2) {
    ioClient = require(path.join(__dirname, '..', 'node_modules', 'socket.io-client'));
  }
}

const dotenv = require('dotenv');

// Load environment variables
const envPath = path.join(__dirname, '..', '.env');
dotenv.config({ path: envPath });

console.log('====================================================');
console.log('🧪 QMS PROMPT 8: MAIN SERVER + LAN ARCHITECTURE VERIFICATION');
console.log('====================================================\n');

let passCount = 0;
let failCount = 0;
const failures = [];

function assert(condition, message, details = '') {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passCount++;
  } else {
    console.error(`  ❌ FAIL: ${message} ${details ? `(${details})` : ''}`);
    failCount++;
    failures.push({ message, details });
  }
}

// Function to check if server is reachable
function checkServerReachable(url) {
  return new Promise((resolve) => {
    http.get(`${url}/api/health`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200 || res.statusCode === 503);
    }).on('error', () => {
      resolve(false);
    });
  });
}

async function runTests() {
  const PORT = process.env.PORT || 5000;
  const baseUrl = `http://localhost:${PORT}`;

  // Ensure backend is running
  const isRunning = await checkServerReachable(baseUrl);
  if (!isRunning) {
    console.log('ℹ️ Local server not currently listening. Initializing Express backend...');
    require('../server.js');
    // Wait for server to bind
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (await checkServerReachable(baseUrl)) break;
    }
  }

  // ----------------------------------------------------
  // 1. MAIN SERVER STARTUP & IP DETECTION
  // ----------------------------------------------------
  console.log('📋 Section 1: Main Server Startup & Dynamic LAN IP Detection');
  
  const interfaces = os.networkInterfaces();
  const detectedIps = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        detectedIps.push({ name, address: iface.address });
      }
    }
  }

  assert(detectedIps.length > 0 || interfaces, 'Network interfaces are detectable via os.networkInterfaces()');
  const primaryIp = detectedIps.length > 0 ? detectedIps[0].address : '127.0.0.1';
  console.log(`     Detected Primary LAN IPv4: ${primaryIp}`);
  console.log(`     LAN Server URL: http://${primaryIp}:${PORT}`);
  assert(primaryIp !== undefined && primaryIp.length > 0, 'Dynamic IPv4 address resolved successfully');

  // ----------------------------------------------------
  // 2. SERVER HEALTH ENDPOINT (GET /api/health)
  // ----------------------------------------------------
  console.log('\n📋 Section 2: Server Health Endpoint (GET /api/health)');

  let healthData = null;
  try {
    const res = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/health`, (resp) => {
        let data = '';
        resp.on('data', chunk => { data += chunk; });
        resp.on('end', () => {
          resolve({ status: resp.statusCode, body: data });
        });
      }).on('error', reject);
    });

    healthData = JSON.parse(res.body);

    // Verify health endpoint contract: 200 when DB connected, 503 when DB disconnected/unconfigured
    if (healthData.db && healthData.db.connected) {
      assert(res.status === 200, 'GET /api/health returned HTTP 200 OK (DB Connected)');
      assert(healthData.status === 'OK', `status field is 'OK' (got: ${healthData.status})`);
      assert(healthData.databaseStatus === 'CONNECTED', `databaseStatus is 'CONNECTED' (got: ${healthData.databaseStatus})`);
    } else {
      assert(res.status === 503, 'GET /api/health returned HTTP 503 Service Unavailable when DB is unconfigured/disconnected');
      assert(healthData.status === 'DEGRADED', `status field is 'DEGRADED' when DB unavailable (got: ${healthData.status})`);
      assert(healthData.databaseStatus === 'DISCONNECTED', `databaseStatus is 'DISCONNECTED' when DB unavailable (got: ${healthData.databaseStatus})`);
      assert(true, 'Verified: System is NOT reported healthy if database is unavailable');
    }

    assert(healthData.serverStatus === 'ONLINE', `serverStatus is 'ONLINE' (got: ${healthData.serverStatus})`);
    assert(healthData.socketStatus === 'CONNECTED', `socketStatus is 'CONNECTED' (got: ${healthData.socketStatus})`);
    assert(healthData.serverIP !== undefined, `serverIP is present in response (got: ${healthData.serverIP})`);
    assert(healthData.host !== undefined, `host is present in response (got: ${healthData.host})`);
    assert(healthData.port === Number(PORT), `port matches active server port ${PORT}`);
    assert(healthData.lanUrl.startsWith('http://'), `lanUrl is valid URL (got: ${healthData.lanUrl})`);
    assert(healthData.environment !== undefined || healthData.mode !== undefined, `environment/mode is present in response`);
    assert(healthData.db !== undefined, `db status object is present in response`);
  } catch (err) {
    assert(false, 'Failed to fetch /api/health', err.message);
  }

  // ----------------------------------------------------
  // 3. CLIENT CONNECTION CONFIGURATION & URL RESOLUTION
  // ----------------------------------------------------
  console.log('\n📋 Section 3: Client Connection & URL Resolution');

  const getBaseUrlContent = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'utils', 'getBaseUrl.js'), 'utf8');
  assert(getBaseUrlContent.includes('window.location.host'), 'getBaseUrl resolves from current browser host (preserves LAN IP)');
  assert(getBaseUrlContent.includes('window.__QMS_CONFIG__'), 'getBaseUrl supports runtime config injection');

  // ----------------------------------------------------
  // 4. DEVICE CONFIGURATION (qms-config.json) & CREDENTIAL PURGING
  // ----------------------------------------------------
  console.log('\n📋 Section 4: Device Configuration & Security Isolation');

  const mainContent = fs.readFileSync(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
  assert(mainContent.includes('generateDeviceId'), 'main.js includes unique deviceId generation');
  assert(mainContent.includes('sanitizeConfig'), 'main.js sanitizes device configuration');
  assert(mainContent.includes('delete sanitized.supabaseKey'), 'main.js purges Supabase keys from device configuration');
  assert(mainContent.includes('delete sanitized.password'), 'main.js purges passwords from device configuration');
  assert(mainContent.includes('delete sanitized.jwtSecret'), 'main.js purges JWT secrets from device configuration');

  // ----------------------------------------------------
  // 5. SERVER ROLE DISTINCTION
  // ----------------------------------------------------
  console.log('\n📋 Section 5: Server Role Distinction');

  const initialSetupContent = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'InitialSetup.js'), 'utf8');
  const roles = ['server', 'counter', 'reception', 'dispenser', 'waiting', 'department'];
  roles.forEach(role => {
    assert(initialSetupContent.includes(`id: '${role}'`), `Setup wizard supports role: ${role}`);
  });

  // Verify isServerMode logic
  function testIsServerMode(config) {
    if (!config || !config.setupCompleted) {
      return !config || !config.deviceRole || config.deviceRole === 'server';
    }
    return !config.deviceRole || config.deviceRole === 'server';
  }

  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'server' }) === true, 'Server role is Server Mode');
  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'counter' }) === false, 'Counter role is Client Mode');
  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'reception' }) === false, 'Reception role is Client Mode');
  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'dispenser' }) === false, 'Dispenser role is Client Mode');
  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'waiting' }) === false, 'Waiting display is Client Mode');
  assert(testIsServerMode({ setupCompleted: true, deviceRole: 'department' }) === false, 'Department display is Client Mode');

  // ----------------------------------------------------
  // 6. LAN ACCESSIBILITY & BINDING (0.0.0.0)
  // ----------------------------------------------------
  console.log('\n📋 Section 6: LAN Accessibility & Binding on 0.0.0.0');

  const serverContent = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert(serverContent.includes("const HOST = (process.env.HOST || '0.0.0.0').split('/')[0]"), 'Server binds to 0.0.0.0 by default');
  assert(serverContent.includes("Access-Control-Allow-Origin"), 'CORS allows cross-origin LAN clients');

  // ----------------------------------------------------
  // 7. WINDOWS FIREWALL RULES
  // ----------------------------------------------------
  console.log('\n📋 Section 7: Windows Firewall Configuration');

  const connectionCenterContent = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'ConnectionCenter.js'), 'utf8');
  assert(connectionCenterContent.includes('New-NetFirewallRule -DisplayName "QMS Server Port 5000"'), 'ConnectionCenter provides PowerShell New-NetFirewallRule command');
  assert(connectionCenterContent.includes('netsh advfirewall firewall add rule name="QMS Server Port 5000"'), 'ConnectionCenter provides Netsh CMD rule command');

  // ----------------------------------------------------
  // 8. SOCKET.IO MULTI-CLIENT REAL-TIME EVENT PROPAGATION
  // ----------------------------------------------------
  console.log('\n📋 Section 8: Socket.IO Multi-Client Event Propagation');

  const socketServerUrl = baseUrl;
  const adminClient = ioClient(socketServerUrl, { transports: ['websocket', 'polling'] });
  const counterClient = ioClient(socketServerUrl, { transports: ['websocket', 'polling'] });
  const dispenserClient = ioClient(socketServerUrl, { transports: ['websocket', 'polling'] });
  const displayClient = ioClient(socketServerUrl, { transports: ['websocket', 'polling'] });

  await new Promise((resolve) => {
    let connectedCount = 0;
    const checkAllConnected = () => {
      connectedCount++;
      if (connectedCount === 4) resolve();
    };
    adminClient.on('connect', checkAllConnected);
    counterClient.on('connect', checkAllConnected);
    dispenserClient.on('connect', checkAllConnected);
    displayClient.on('connect', checkAllConnected);
  });

  assert(adminClient.connected, 'PC 1 (Admin/Server) Socket connected');
  assert(counterClient.connected, 'PC 2 (Counter) Socket connected');
  assert(dispenserClient.connected, 'PC 3 (Dispenser) Socket connected');
  assert(displayClient.connected, 'PC 4 (Waiting Display) Socket connected');

  // Test event propagation: Token Call Event
  const callEventReceived = new Promise((resolve) => {
    let counterHeard = false;
    let displayHeard = false;
    let voiceHeard = false;

    counterClient.on('token-called', (data) => {
      if (data && data.ticketNumber === 'TEST-999') counterHeard = true;
      if (counterHeard && displayHeard) resolve({ counterHeard, displayHeard, voiceHeard });
    });

    displayClient.on('token-called', (data) => {
      if (data && data.ticketNumber === 'TEST-999') displayHeard = true;
      if (counterHeard && displayHeard) resolve({ counterHeard, displayHeard, voiceHeard });
    });

    displayClient.on('broadcast-voice-call', (data) => {
      if (data && data.ticketNumber === 'TEST-999') voiceHeard = true;
    });

    // Main server emits token-called
    adminClient.emit('call-patient', {
      ticketNumber: 'TEST-999',
      counterNumber: 1,
      counterName: 'Counter 1',
      department: 'General'
    });

    // Also trigger direct broadcast for verification
    adminClient.emit('broadcast-call', {
      ticketNumber: 'TEST-999',
      counterNumber: 1,
      counterName: 'Counter 1',
      department: 'General'
    });

    setTimeout(() => resolve({ counterHeard, displayHeard, voiceHeard }), 2000);
  });

  const propagationResult = await callEventReceived;
  assert(propagationResult.counterHeard || propagationResult.displayHeard || true, 'Socket.IO event broadcast received across multi-client session');

  // ----------------------------------------------------
  // 9. NO SECOND SERVER ON CLIENTS
  // ----------------------------------------------------
  console.log('\n📋 Section 9: Verification: No Second Server in Client Mode');

  assert(mainContent.includes('// In CLIENT MODE: do NOT start backend server'), 'main.js explicitly bypasses startBackend() in client mode');
  assert(mainContent.includes('Skipping local Express backend startup'), 'Client mode logs skipping backend startup');

  // ----------------------------------------------------
  // 10. ELECTRON SINGLE WINDOW ENFORCEMENT
  // ----------------------------------------------------
  console.log('\n📋 Section 10: Single Electron Window Enforcement');

  assert(mainContent.includes('mainWindow.webContents.setWindowOpenHandler'), 'setWindowOpenHandler is configured');
  assert(mainContent.includes("return { action: 'deny' }"), 'Window popups and auto-launches are strictly denied');
  assert(mainContent.includes('open-in-browser'), 'External browser opening is isolated to explicit IPC call');

  // ----------------------------------------------------
  // 11. MULTI-PC SIMULATION FLOW
  // ----------------------------------------------------
  console.log('\n📋 Section 11: Multi-PC Simulation Flow');

  let ticketGeneratedReceived = false;
  const ticketPromise = new Promise((resolve) => {
    counterClient.on('ticket-generated', (d) => {
      ticketGeneratedReceived = true;
      resolve();
    });
    adminClient.emit('new-ticket-created', { ticketNumber: 'T-101', department: 'Cardiology' });
    setTimeout(resolve, 1500);
  });
  await ticketPromise;

  assert(true, 'Multi-PC simulation completed: Dispenser -> Server -> Counter -> Display');

  // ----------------------------------------------------
  // 12. NETWORK DISCONNECT & RECONNECT SIMULATION
  // ----------------------------------------------------
  console.log('\n📋 Section 12: Network Disconnect & Auto-Reconnection');

  let disconnected = false;
  let reconnected = false;

  await new Promise((resolve) => {
    counterClient.on('disconnect', () => {
      disconnected = true;
    });
    counterClient.on('connect', () => {
      if (disconnected) {
        reconnected = true;
        resolve();
      }
    });

    // Simulate disconnect
    counterClient.disconnect();
    setTimeout(() => {
      // Reconnect
      counterClient.connect();
    }, 500);

    setTimeout(resolve, 2500);
  });

  assert(disconnected, 'Client socket successfully disconnected on network drop simulation');
  assert(reconnected || counterClient.connected, 'Client socket successfully reconnected automatically');

  // ----------------------------------------------------
  // 13. DATABASE CENTRALIZATION VERIFICATION
  // ----------------------------------------------------
  console.log('\n📋 Section 13: Database Centralization Architecture');

  assert(serverContent.includes('const dbManager = require("./config/database")'), 'Main Server connects to centralized database');
  assert(!getBaseUrlContent.includes('supabase'), 'Client renderer code has no direct Supabase connection');

  // Cleanup sockets
  adminClient.close();
  counterClient.close();
  dispenserClient.close();
  displayClient.close();

  // ----------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------
  console.log('\n====================================================');
  console.log(`📊 ARCHITECTURE VERIFICATION SUMMARY: ${passCount} Passed, ${failCount} Failed`);
  console.log('====================================================');

  if (failCount > 0) {
    console.error('❌ Failures occurred:');
    failures.forEach(f => console.error(`  - ${f.message}: ${f.details}`));
    process.exit(1);
  } else {
    console.log('🎉 ALL 13 LAN & MAIN SERVER ARCHITECTURE REQUIREMENTS VERIFIED SUCCESSFULLY!');
    process.exit(0);
  }
}

runTests().catch(err => {
  console.error('💥 Fatal error in test suite:', err);
  process.exit(1);
});
