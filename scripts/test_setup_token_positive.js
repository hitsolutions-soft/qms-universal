const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

async function runPositiveSetupTokenTest() {
  console.log('▶ Running Setup-Token POSITIVE test (Valid Origin + Valid Token -> 200 OK)...');

  // 1. Prepare valid bootstrap token in ProgramData
  const programDataDir = process.env.ALLUSERSPROFILE || 'C:\\ProgramData';
  const qmsDir = path.join(programDataDir, 'HospitalQMS');
  if (!fs.existsSync(qmsDir)) {
    fs.mkdirSync(qmsDir, { recursive: true });
  }
  const tokenFile = path.join(qmsDir, 'setup-token.txt');
  if (fs.existsSync(tokenFile)) {
    try { fs.unlinkSync(tokenFile); } catch (_) {}
  }
  const validToken = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, validToken, 'utf8');

  // 2. Set up Express application
  const express = require('../backend/node_modules/express');
  const app = express();
  app.use(express.json());

  // 3. Stub DAL methods on the shared DAL singleton to protect operational data
  const dal = require('../backend/config/dal');
  const origGetSystemSettings = dal.getSystemSettings;
  const origGetUsers = dal.getUsers;
  const origCompleteInitialSetupAtomic = dal.completeInitialSetupAtomic;

  dal.getSystemSettings = async () => ({ isSetupComplete: false });
  dal.getUsers = async (query) => {
    if (query && query.role === 'admin') return [];
    return [];
  };
  dal.completeInitialSetupAtomic = async (params) => {
    console.log(`  [DAL_MOCK] completeInitialSetupAtomic invoked for user '${params.targetUsername}'`);
    return {
      settings: { isSetupComplete: true, hospitalName: params.hospitalInfo.hospitalName },
      adminUser: { id: 1, username: params.targetUsername, role: 'admin' }
    };
  };

  const settingsRouter = require('../backend/routes/settings');
  app.use('/api/settings', settingsRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const testPort = server.address().port;
  process.env.PORT = testPort;

  try {
    // 4. Send request with VALID Origin and VALID token
    const requestPayload = JSON.stringify({
      setupToken: validToken,
      hospitalInfo: { hospitalName: 'General Hospital QMS' },
      adminAccount: { username: 'sysadmin', password: 'ValidAdminPass123!' },
      departments: [{ name: 'OPD' }],
      counters: [{ number: 1, name: 'Counter 1' }]
    });

    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/api/settings/complete-setup',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': `http://localhost:${testPort}`,
          'x-setup-token': validToken,
          'Content-Length': Buffer.byteLength(requestPayload)
        }
      }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: JSON.parse(body || '{}')
          });
        });
      });

      req.on('error', reject);
      req.write(requestPayload);
      req.end();
    });

    console.log(`  Response Status: ${response.statusCode}`);
    console.log(`  Response Body:`, response.body);

    assert.strictEqual(response.statusCode, 200, `Expected 200 OK but got ${response.statusCode}`);
    assert.strictEqual(response.body.success, true, 'Expected body.success to be true');
    console.log('✅ POSITIVE TEST PASSED: Valid origin + valid token successfully returned 200 OK!');
  } finally {
    // Restore DAL originals and close server
    dal.getSystemSettings = origGetSystemSettings;
    dal.getUsers = origGetUsers;
    dal.completeInitialSetupAtomic = origCompleteInitialSetupAtomic;

    await new Promise((resolve) => server.close(resolve));
    if (fs.existsSync(tokenFile)) {
      try { fs.unlinkSync(tokenFile); } catch (_) {}
    }
  }
}

runPositiveSetupTokenTest().catch((err) => {
  console.error('❌ POSITIVE TEST FAILED:', err);
  process.exit(1);
});
