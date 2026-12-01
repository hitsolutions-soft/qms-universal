const assert = require('assert');

console.log('🧪 Starting Database Fallback Prevention & 503 Error Test Suite...\n');

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, testFn) {
  try {
    testFn();
    console.log(`  ✅ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    testsFailed++;
  }
}

async function runAsyncTest(name, testFn) {
  try {
    await testFn();
    console.log(`  ✅ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    testsFailed++;
  }
}

async function runAllTests() {
  const originalEnv = { ...process.env };

  console.log('====================================================');
  console.log('1. PRODUCTION GUARD MATRIX (canFallbackToOffline)');
  console.log('====================================================');

  const supabaseManager = require('../config/supabase');

  runTest('Production rejects fallback with AUTO_OFFLINE_FALLBACK=true', () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTO_OFFLINE_FALLBACK = 'true';
    delete process.env.ALLOW_OFFLINE_MOCK;
    delete process.env.OFFLINE_MODE;
    delete process.env.SUPABASE_URL;
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
  });

  runTest('Production rejects fallback even with ALLOW_OFFLINE_MOCK=true', () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_OFFLINE_MOCK = 'true';
    process.env.AUTO_OFFLINE_FALLBACK = 'true';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
  });

  runTest('Production rejects fallback even with OFFLINE_MODE=true', () => {
    process.env.NODE_ENV = 'production';
    process.env.OFFLINE_MODE = 'true';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
  });

  runTest('Production rejects fallback with SUPABASE_URL=local or mock', () => {
    process.env.NODE_ENV = 'production';
    process.env.SUPABASE_URL = 'local';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
    process.env.SUPABASE_URL = 'mock';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
  });

  runTest('Non-production (test/dev) allows offline fallback when configured', () => {
    delete process.env.SUPABASE_URL;
    delete process.env.OFFLINE_MODE;

    process.env.NODE_ENV = 'test';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), true);

    process.env.NODE_ENV = 'development';
    process.env.AUTO_OFFLINE_FALLBACK = 'true';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), true);

    process.env.AUTO_OFFLINE_FALLBACK = 'false';
    assert.strictEqual(supabaseManager.canFallbackToOffline(), false);
  });

  console.log('\n====================================================');
  console.log('2. PRODUCTION DIRECT INVOCATION & DIRECT IMPORT PROTECTION');
  console.log('====================================================');

  runTest('enableOfflineMode() returns false and enters ERROR in production', () => {
    process.env.NODE_ENV = 'production';
    const result = supabaseManager.enableOfflineMode();
    assert.strictEqual(result, false, 'enableOfflineMode must return false in production');
    assert.strictEqual(supabaseManager.isOfflineMode, false, 'isOfflineMode must remain false');
    assert.strictEqual(supabaseManager.isConnected(), false, 'isConnected must be false');
    assert.strictEqual(supabaseManager.state, 'ERROR', 'State must be ERROR');
  });

  runTest('Direct instantiation of mockSupabaseClient throws in production', () => {
    process.env.NODE_ENV = 'production';
    const createMockSupabaseClient = require('../config/mockSupabaseClient');
    assert.throws(
      () => {
        createMockSupabaseClient();
      },
      (err) => {
        assert.ok(err.message.includes('cannot be instantiated in production'));
        return true;
      }
    );
  });

  console.log('\n====================================================');
  console.log('3. STARTUP, RECONNECT & RECONFIG IN PRODUCTION');
  console.log('====================================================');

  await runAsyncTest('initialize() with explicit offline flags in production never activates mock', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OFFLINE_MODE = 'true';
    process.env.SUPABASE_URL = 'local';

    const result = await supabaseManager.initialize();
    assert.strictEqual(result, false);
    assert.strictEqual(supabaseManager.isOfflineMode, false);
    assert.strictEqual(supabaseManager.isConnected(), false);
  });

  await runAsyncTest('Failed initialization in production transitions to ERROR without mock substitution', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SUPABASE_URL = 'https://unresolvable-project-ref-xyz.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key-for-testing';
    process.env.SUPABASE_ANON_KEY = 'mock-anon-key-for-testing';
    process.env.AUTO_OFFLINE_FALLBACK = 'true';
    delete process.env.ALLOW_OFFLINE_MOCK;
    delete process.env.OFFLINE_MODE;

    const result = await supabaseManager.initialize();
    assert.strictEqual(result, false);
    assert.strictEqual(supabaseManager.isConnected(), false);
    assert.strictEqual(supabaseManager.isOfflineMode, false);
    assert.strictEqual(supabaseManager.state, 'ERROR');
  });

  await runAsyncTest('reconfigure() with invalid credentials retains ERROR state and refuses mock in production', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_OFFLINE_MOCK;
    delete process.env.OFFLINE_MODE;

    const success = await supabaseManager.reconfigure({
      url: 'https://invalid-nonexistent-project.supabase.co',
      anonKey: 'invalid-anon',
      serviceRoleKey: 'invalid-service'
    });

    assert.strictEqual(success, false);
    assert.strictEqual(supabaseManager.isConnected(), false);
    assert.strictEqual(supabaseManager.isOfflineMode, false);
    assert.strictEqual(supabaseManager.state, 'ERROR');
  });

  await runAsyncTest('getServiceClient() throws structured 503 SERVICE_UNAVAILABLE when not connected', async () => {
    await supabaseManager.close();

    assert.strictEqual(supabaseManager.isConnected(), false);
    assert.throws(
      () => {
        supabaseManager.getServiceClient();
      },
      (err) => {
        assert.strictEqual(err.status, 503);
        assert.strictEqual(err.code, 'SERVICE_UNAVAILABLE');
        assert.ok(err.message.includes('Database unavailable'));
        return true;
      }
    );
  });

  await runAsyncTest('getHealthReport() accurately reflects disconnected ERROR state with connected=false', async () => {
    const report = await supabaseManager.getHealthReport();
    assert.strictEqual(report.provider, 'supabase');
    assert.ok(['ERROR', 'DISCONNECTED'].includes(report.status), 'Status must be non-connected');
    assert.strictEqual(report.connected, false);
    assert.strictEqual(report.isOfflineMode, false);
    assert.ok(report.lastError);
  });

  console.log('\n====================================================');
  console.log('4. DATA ACCESS LAYER (DAL) 503 PROPAGATION');
  console.log('====================================================');

  const dal = require('../config/supabaseDAL');

  runTest('dal.client property throws 503 SERVICE_UNAVAILABLE on each access when disconnected', () => {
    assert.throws(
      () => {
        const client = dal.client;
      },
      (err) => {
        assert.strictEqual(err.status, 503);
        assert.strictEqual(err.code, 'SERVICE_UNAVAILABLE');
        return true;
      }
    );
  });

  await runAsyncTest('dal.generateTicket() throws 503 SERVICE_UNAVAILABLE without writing data', async () => {
    await assert.rejects(
      async () => {
        await dal.generateTicket({
          departmentId: 'dept-test-123',
          patientName: 'Test Patient',
          priority: 'normal'
        });
      },
      (err) => {
        assert.strictEqual(err.status, 503);
        assert.strictEqual(err.code, 'SERVICE_UNAVAILABLE');
        return true;
      }
    );
  });

  await runAsyncTest('dal.getDepartments() throws 503 SERVICE_UNAVAILABLE', async () => {
    await assert.rejects(
      async () => {
        await dal.getDepartments();
      },
      (err) => {
        assert.strictEqual(err.status, 503);
        assert.strictEqual(err.code, 'SERVICE_UNAVAILABLE');
        return true;
      }
    );
  });

  console.log('\n====================================================');
  console.log('5. ROUTE LEVEL 503 RESPONSE & SIDE-EFFECT SUPPRESSION');
  console.log('====================================================');

  await runAsyncTest('POST /api/tickets/generate returns 503 and suppresses socket/print side-effects', async () => {
    const ticketsRouter = require('../routes/tickets');
    const generateLayer = ticketsRouter.stack.find(
      (layer) => layer.route && layer.route.path === '/generate' && layer.route.methods.post
    );
    assert.ok(generateLayer, 'POST /generate route must exist');
    const handler = generateLayer.route.stack[generateLayer.route.stack.length - 1].handle;

    let emittedEvents = [];
    const mockReq = {
      body: {
        departmentId: 'dept-test-123',
        patientName: 'John Doe',
        patientPhone: '1234567890',
        priority: 'normal'
      },
      app: {
        get: (key) => {
          if (key === 'io') {
            return {
              emit: (eventName, data) => {
                emittedEvents.push({ eventName, data });
              }
            };
          }
          return null;
        }
      }
    };

    let responseStatus = null;
    let responseBody = null;
    const mockRes = {
      status: function (code) {
        responseStatus = code;
        return this;
      },
      json: function (data) {
        responseBody = data;
        return this;
      }
    };

    await handler(mockReq, mockRes);

    assert.strictEqual(responseStatus, 503, 'HTTP status must be 503 Service Unavailable');
    assert.strictEqual(responseBody.success, false);
    assert.strictEqual(responseBody.code, 'SERVICE_UNAVAILABLE');
    assert.strictEqual(emittedEvents.length, 0, 'No socket events or announcements should have been emitted');
  });

  await runAsyncTest('POST /api/counters/:id/call-next returns 503 and suppresses announcements when DB is down', async () => {
    const countersRouter = require('../routes/counters');
    const callNextLayer = countersRouter.stack.find(
      (layer) => layer.route && layer.route.path === '/:id/call-next' && layer.route.methods.post
    );
    assert.ok(callNextLayer, 'POST /:id/call-next route must exist');
    const handler = callNextLayer.route.stack[callNextLayer.route.stack.length - 1].handle;

    let announcementsPlayed = 0;
    let emittedEvents = [];
    const mockReq = {
      params: { id: 'c1' },
      body: { departmentId: 'dept-1' },
      user: { username: 'operator1' },
      app: {
        get: (key) => {
          if (key === 'io') {
            return {
              emit: (eventName, data) => emittedEvents.push({ eventName, data }),
              to: () => ({ emit: () => {} })
            };
          }
          if (key === 'centralizedVoiceSystem') {
            return {
              playUrduAnnouncement: async () => { announcementsPlayed++; }
            };
          }
          return null;
        }
      }
    };

    let responseStatus = null;
    let responseBody = null;
    const mockRes = {
      status: function (code) {
        responseStatus = code;
        return this;
      },
      json: function (data) {
        responseBody = data;
        return this;
      }
    };

    await handler(mockReq, mockRes);

    assert.strictEqual(responseStatus, 503, 'HTTP status must be 503 Service Unavailable');
    assert.strictEqual(responseBody.success, false);
    assert.strictEqual(responseBody.code, 'SERVICE_UNAVAILABLE');
    assert.strictEqual(announcementsPlayed, 0, 'No voice announcements should have played');
    assert.strictEqual(emittedEvents.length, 0, 'No socket events should have been broadcast');
  });

  await runAsyncTest('authenticateToken middleware returns 503 instead of 401 when DB is down', async () => {
    const jwt = require('jsonwebtoken');
    const { authenticateToken } = require('../middleware/auth');

    const validToken = jwt.sign(
      { userId: '11111111-1111-1111-1111-111111111111', username: 'testuser', role: 'admin' },
      process.env.JWT_SECRET || 'your-jwt-secret-key-here',
      { expiresIn: '1h' }
    );

    const mockReq = {
      headers: {
        authorization: `Bearer ${validToken}`
      }
    };

    let responseStatus = null;
    let responseBody = null;
    const mockRes = {
      status: function (code) {
        responseStatus = code;
        return this;
      },
      json: function (data) {
        responseBody = data;
        return this;
      }
    };

    let nextCalled = false;
    await authenticateToken(mockReq, mockRes, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false, 'next() must not be called when DB fails');
    assert.strictEqual(responseStatus, 503, 'Status must be 503 Service Unavailable, not 401 Unauthorized');
    assert.strictEqual(responseBody.code, 'SERVICE_UNAVAILABLE');
  });

  console.log('\n====================================================');
  console.log('6. EXPLICIT OFFLINE MODE (ALLOWED ONLY IN DEV/TEST)');
  console.log('====================================================');

  runTest('enableOfflineMode() succeeds when explicitly called in test environment', () => {
    process.env.NODE_ENV = 'test';
    const success = supabaseManager.enableOfflineMode();
    assert.strictEqual(success, true, 'enableOfflineMode() should succeed in test env');
    assert.strictEqual(supabaseManager.isConnected(), true);
    assert.strictEqual(supabaseManager.isOfflineMode, true);
    assert.strictEqual(supabaseManager.state, 'CONNECTED');

    // Clean up
    supabaseManager.close();
  });

  // Restore original environment
  process.env = originalEnv;

  console.log('\n====================================================');
  console.log(`TOTAL TESTS: ${testsPassed + testsFailed}`);
  console.log(`PASSED: ${testsPassed}`);
  console.log(`FAILED: ${testsFailed}`);
  console.log('====================================================\n');

  if (testsFailed > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Unhandled error in test suite:', err);
  process.exit(1);
});
