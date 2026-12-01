const http = require('http');

// Emulate testServerConnection logic from main.js
function testServerConnection(targetUrl) {
  const urlToTest = targetUrl || 'http://localhost:5000';
  const cleanUrl = urlToTest.endsWith('/') ? urlToTest.slice(0, -1) : urlToTest;
  const healthUrl = `${cleanUrl}/api/health`;

  return new Promise((resolve) => {
    const req = http.get(healthUrl, { timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const isQms = Boolean(data.app === 'hospital-qms' || data.service === 'Hospital Queue Management System' || data.databaseProvider === 'local_postgresql');
          if (!isQms) {
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: false,
              errorType: 'incompatible_endpoint',
              message: 'Endpoint responded, but does not identify as an authentic Hospital QMS server. Please verify the IP address and port.'
            });
          }

          const dbConnected = Boolean(data.database === 'Connected' || data.database === 'connected' || data.databaseStatus === 'CONNECTED' || (data.db && data.db.connected));
          if (!dbConnected) {
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: true,
              errorType: 'database_unavailable',
              message: 'Hospital QMS server is reachable, but its database is disconnected or unavailable. Please inspect the database service on the main server.'
            });
          }

          resolve({
            success: true,
            reachable: true,
            apiAvailable: true,
            errorType: null,
            message: 'Hospital QMS server and database verified!'
          });
        } catch (e) {
          resolve({
            success: false,
            reachable: true,
            apiAvailable: false,
            errorType: 'incompatible_endpoint',
            message: 'Server responded, but payload is not a valid Hospital QMS health response.'
          });
        }
      });
    });

    req.on('error', (err) => {
      resolve({
        success: false,
        reachable: false,
        apiAvailable: false,
        errorType: 'unreachable',
        message: `Connection failed: ${err.message}. Verify the server is running and the port is reachable.`
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({
        success: false,
        reachable: false,
        apiAvailable: false,
        errorType: 'unreachable',
        message: 'Connection timed out after 3 seconds.'
      });
    });
  });
}

async function run() {
  console.log('Testing connection diagnosis matrix...');

  // 1. Live QMS server
  const r1 = await testServerConnection('http://127.0.0.1:5000');
  console.log('1. Live QMS Server:', r1.success ? 'PASS (success: true)' : 'FAIL', r1);

  // 2. Unreachable port
  const r2 = await testServerConnection('http://127.0.0.1:59999');
  console.log('2. Unreachable port:', r2.errorType === 'unreachable' ? 'PASS (unreachable)' : 'FAIL', r2.errorType);

  // 3. Incompatible endpoint (mock server)
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'Apache Web Server' }));
    }
  });
  await new Promise(res => mockServer.listen(5098, res));
  const r3 = await testServerConnection('http://127.0.0.1:5098');
  mockServer.close();
  console.log('3. Incompatible endpoint:', r3.errorType === 'incompatible_endpoint' ? 'PASS (incompatible_endpoint)' : 'FAIL', r3.errorType);

  // 4. Database unavailable (mock server)
  const mockDbDown = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ databaseProvider: 'local_postgresql', databaseStatus: 'DISCONNECTED', db: { connected: false } }));
    }
  });
  await new Promise(res => mockDbDown.listen(5099, res));
  const r4 = await testServerConnection('http://127.0.0.1:5099');
  mockDbDown.close();
  console.log('4. Database unavailable:', r4.errorType === 'database_unavailable' ? 'PASS (database_unavailable)' : 'FAIL', r4.errorType);

  if (r1.success && r2.errorType === 'unreachable' && r3.errorType === 'incompatible_endpoint' && r4.errorType === 'database_unavailable') {
    console.log('\nALL 4 CONNECTION TEST SCENARIOS PASSED PERFECTLY!');
  } else {
    process.exit(1);
  }
}

run();
