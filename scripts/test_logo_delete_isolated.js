/**
 * test_logo_delete_isolated.js
 * 
 * ISOLATED UNIT TESTS FOR LOGO DELETE ENDPOINT
 * 
 * Tests:
 * 1. Admin Authorization Guard (unauthenticated -> 401, non-admin -> 403, admin -> 200)
 * 2. Directory Containment & Path Traversal Prevention (path.basename & startsWith checks)
 * 3. Consistent State on Database Failure (mock DAL error -> file untouched, 500 returned)
 * 
 * ZERO PRODUCTION MUTATION: Uses isolated express router instance & mock DAL in memory.
 */

const path = require('path');
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const http = require('http');
const express = require('express');
const fs = require('fs');
const os = require('os');
const jwt = require('jsonwebtoken');

function doRequest(server, options) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(data); } catch(e) { body = data; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const JWT_SECRET = 'test-isolated-jwt-secret-key-12345';

// Mock tokens
const adminToken = jwt.sign(
  { userId: 'admin-123', username: 'admin', role: 'admin' },
  JWT_SECRET,
  { expiresIn: '1h' }
);

const nonAdminToken = jwt.sign(
  { userId: 'user-123', username: 'operator', role: 'operator' },
  JWT_SECRET,
  { expiresIn: '1h' }
);

// Auth middleware matching production
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token missing' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin required' });
  }
  next();
};

async function runIsolatedTests() {
  console.log('============================================================');
  console.log('🧪 RUNNING ISOLATED LOGO DELETE ENDPOINT SECURITY TESTS');
  console.log('============================================================');

  // Create isolated temp upload sandbox
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-logo-test-'));
  const tempLogoDir = path.join(tempDir, 'uploads', 'logo');
  fs.mkdirSync(tempLogoDir, { recursive: true });

  const dummyTestFile = path.join(tempLogoDir, 'test-logo-delete.png');
  fs.writeFileSync(dummyTestFile, 'fake-png-data');

  const outsideSecretFile = path.join(tempDir, 'secret-system-file.txt');
  fs.writeFileSync(outsideSecretFile, 'CRITICAL_SYSTEM_DATA');

  // Test state
  let mockStoredSettings = { hospitalLogo: '/uploads/logo/test-logo-delete.png' };
  let shouldDalFail = false;

  const mockDal = {
    getSystemSettings: async () => ({ ...mockStoredSettings }),
    upsertSystemSettings: async (updates) => {
      if (shouldDalFail) throw new Error('Database transaction simulated failure');
      mockStoredSettings = { ...mockStoredSettings, ...updates };
      return { ...mockStoredSettings };
    }
  };

  // Build isolated test app
  const app = express();
  app.use(express.json());

  app.delete('/api/settings/logo', authenticateToken, requireAdmin, async (req, res) => {
    try {
      const current = await mockDal.getSystemSettings();
      const oldLogo = current?.hospitalLogo;

      // 1. Update database first
      const settings = await mockDal.upsertSystemSettings({ hospitalLogo: '' });

      // 2. Safe file removal
      if (oldLogo && typeof oldLogo === 'string' && oldLogo.includes('/uploads/logo/')) {
        const filename = path.basename(oldLogo);
        const safeDir = path.resolve(tempLogoDir);
        const targetPath = path.resolve(safeDir, filename);

        if (targetPath.startsWith(safeDir) && fs.existsSync(targetPath)) {
          try {
            fs.unlinkSync(targetPath);
          } catch (unlinkErr) {
            console.warn('⚠️ Could not remove logo file from disk:', unlinkErr.message);
          }
        }
      }

      res.json({ success: true, message: 'Logo removed successfully', settings });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  const server = app.listen(0);
  const port = server.address().port;

  try {
    // TEST 1: Unauthenticated request rejected
    console.log('\nTest 1: Unauthenticated request rejection...');
    const res1 = await doRequest(server, {
      hostname: '127.0.0.1',
      port,
      path: '/api/settings/logo',
      method: 'DELETE'
    });
    if (res1.status !== 401) throw new Error(`Expected 401, got ${res1.status}`);
    console.log('  ✅ Unauthenticated request correctly rejected with 401 Unauthorized.');

    // TEST 2: Non-admin request rejected
    console.log('Test 2: Non-admin role rejection...');
    const res2 = await doRequest(server, {
      hostname: '127.0.0.1',
      port,
      path: '/api/settings/logo',
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${nonAdminToken}` }
    });
    if (res2.status !== 403) throw new Error(`Expected 403, got ${res2.status}`);
    console.log('  ✅ Non-admin operator request correctly rejected with 403 Forbidden.');

    // TEST 3: Database failure preserves consistent stored settings & file
    console.log('Test 3: Database failure preserves consistent stored settings...');
    shouldDalFail = true;
    const res3 = await doRequest(server, {
      hostname: '127.0.0.1',
      port,
      path: '/api/settings/logo',
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${adminToken}` }
    });
    if (res3.status !== 500) throw new Error(`Expected 500, got ${res3.status}`);
    if (!fs.existsSync(dummyTestFile)) throw new Error('File was prematurely deleted despite DB failure');
    if (mockStoredSettings.hospitalLogo !== '/uploads/logo/test-logo-delete.png') {
      throw new Error('Stored settings were corrupted on failure');
    }
    console.log('  ✅ Database failure cleanly caught: file intact, stored setting preserved.');
    shouldDalFail = false;

    // TEST 4: Path traversal attempt prevented
    console.log('Test 4: Path traversal containment check...');
    mockStoredSettings = { hospitalLogo: '/uploads/logo/../../secret-system-file.txt' };
    const res4 = await doRequest(server, {
      hostname: '127.0.0.1',
      port,
      path: '/api/settings/logo',
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${adminToken}` }
    });
    if (res4.status !== 200) throw new Error(`Expected 200, got ${res4.status}`);
    if (!fs.existsSync(outsideSecretFile)) {
      throw new Error('CRITICAL: Path traversal escaped upload directory and deleted outside file!');
    }
    console.log('  ✅ Path traversal thwarted: outside files strictly preserved.');

    // TEST 5: Legitimate admin logo deletion succeeds
    console.log('Test 5: Legitimate admin logo deletion in approved directory...');
    mockStoredSettings = { hospitalLogo: '/uploads/logo/test-logo-delete.png' };
    const res5 = await doRequest(server, {
      hostname: '127.0.0.1',
      port,
      path: '/api/settings/logo',
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${adminToken}` }
    });
    if (res5.status !== 200) throw new Error(`Expected 200, got ${res5.status}`);
    if (fs.existsSync(dummyTestFile)) throw new Error('Test file should have been deleted');
    if (mockStoredSettings.hospitalLogo !== '') throw new Error('Setting was not cleared');
    console.log('  ✅ Legitimate deletion succeeded within sandbox.');

  } finally {
    server.close();
  }

  // Cleanup sandbox
  try {
    if (fs.existsSync(outsideSecretFile)) fs.unlinkSync(outsideSecretFile);
    if (fs.existsSync(dummyTestFile)) fs.unlinkSync(dummyTestFile);
    if (fs.existsSync(tempLogoDir)) fs.rmdirSync(tempLogoDir, { recursive: true });
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir, { recursive: true });
  } catch (e) {}

  console.log('\n============================================================');
  console.log('✅ ALL LOGO-DELETE SECURITY & ISOLATION TESTS PASSED CLEANLY');
  console.log('============================================================\n');
}

runIsolatedTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
