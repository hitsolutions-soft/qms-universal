/**
 * Regression suite for PR #12 code-scanning findings:
 *   - js/cors-misconfiguration-for-credentials (backend/server.js CORS middleware)
 *   - js/missing-rate-limiting (authorized admin, backup and voice routes)
 *
 * Exercises the real middleware modules over HTTP and checks that server.js and the
 * route files keep them wired in.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const express = require(path.join(ROOT, 'backend', 'node_modules', 'express'));
const { createCorsPolicy } = require(path.join(ROOT, 'backend', 'middleware', 'corsPolicy'));
const rateLimits = require(path.join(ROOT, 'backend', 'middleware', 'routeRateLimits'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL: ${name}\n        ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n        ') : err}`);
  }
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, { method = 'GET', path: p = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

(async () => {
  console.log('=== CORS credentials & route rate-limit security regression suite ===');

  // ---------------------------------------------------------------- CORS
  const policy = createCorsPolicy({ allowedHosts: ['localhost', '127.0.0.1', '10.20.30.40'] });
  const corsApp = express();
  corsApp.use(policy.httpCorsMiddleware);
  corsApp.get('/api/health', (req, res) => res.json({ ok: true }));
  const corsServer = await listen(corsApp);

  await test('C1: "null" origin (Electron file:// db-error page) may read health, but never with credentials', async () => {
    const r = await request(corsServer, { path: '/api/health', headers: { Origin: 'null' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers['access-control-allow-origin'], 'null');
    assert.strictEqual(r.headers['access-control-allow-credentials'], undefined, 'credentials must never be granted to an opaque origin');
  });

  await test('C2: LAN origin is allowed without credentials', async () => {
    const r = await request(corsServer, { path: '/api/health', headers: { Origin: 'http://192.168.1.25:5000' } });
    assert.strictEqual(r.headers['access-control-allow-origin'], 'http://192.168.1.25:5000');
    assert.strictEqual(r.headers['access-control-allow-credentials'], undefined);
    assert.strictEqual(r.headers.vary, 'Origin');
  });

  await test('C3: public internet origin gets no CORS grant; its preflight is refused', async () => {
    const r = await request(corsServer, { path: '/api/health', headers: { Origin: 'https://evil.example.com' } });
    assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
    assert.strictEqual(r.headers['access-control-allow-credentials'], undefined);
    const pre = await request(corsServer, { method: 'OPTIONS', path: '/api/health', headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'POST' } });
    assert.strictEqual(pre.status, 403);
  });

  await test('C4: non-http(s) schemes are rejected', async () => {
    assert.strictEqual(policy.isAllowedCorsOrigin('javascript://192.168.1.2'), false);
    assert.strictEqual(policy.isAllowedCorsOrigin('ftp://192.168.1.2'), false);
  });

  await test('C5: credentialed Socket.IO refuses opaque origins but accepts LAN and originless clients', async () => {
    assert.strictEqual(policy.isAllowedSocketOrigin('null'), false);
    assert.strictEqual(policy.isAllowedSocketOrigin('file:///C:/Program%20Files/HitzQMS/db-error.html'), false);
    assert.strictEqual(policy.isAllowedSocketOrigin('https://evil.example.com'), false);
    assert.strictEqual(policy.isAllowedSocketOrigin('http://10.20.30.40:5200'), true);
    assert.strictEqual(policy.isAllowedSocketOrigin(undefined), true);
  });

  await test('C6: server.js uses the shared policy and never grants credentialed HTTP CORS', () => {
    const server = read('backend/server.js');
    assert.ok(/app\.use\(corsPolicy\.httpCorsMiddleware\)/.test(server), 'HTTP CORS middleware must come from middleware/corsPolicy.js');
    assert.ok(/corsPolicy\.isAllowedSocketOrigin\(origin\)/.test(server), 'Socket.IO must use the socket origin check');
    assert.ok(!/Access-Control-Allow-Credentials/i.test(server), 'server.js must not set Access-Control-Allow-Credentials');
    assert.ok(!/Access-Control-Allow-Credentials['"]\s*,/i.test(read('backend/middleware/corsPolicy.js')), 'corsPolicy.js must not set Access-Control-Allow-Credentials');
  });

  corsServer.close();

  // ---------------------------------------------------------- Rate limits
  await test('R1: limiter returns 429 RATE_LIMITED past the limit and refuses before authorization runs', async () => {
    const app = express();
    let authCalls = 0;
    const fakeAuth = (req, res, next) => { authCalls++; req.user = { id: 'admin-a' }; next(); };
    const limiter = rateLimits.createRouteLimiter({ name: 'test', windowMs: 60 * 1000, limit: 3 });
    app.post('/admin-op', limiter, fakeAuth, (req, res) => res.json({ ok: true }));
    const srv = await listen(app);
    try {
      for (let i = 0; i < 3; i++) {
        const ok = await request(srv, { method: 'POST', path: '/admin-op', headers: { 'x-test-user': 'admin-a' } });
        assert.strictEqual(ok.status, 200, `request ${i + 1} should pass`);
      }
      const limited = await request(srv, { method: 'POST', path: '/admin-op', headers: { 'x-test-user': 'admin-a' } });
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(JSON.parse(limited.body).code, 'RATE_LIMITED');
      assert.ok(limited.headers.ratelimit || limited.headers['ratelimit-policy'], 'standard RateLimit headers expected');
      assert.strictEqual(authCalls, 3, 'a rate-limited request must be refused before authorization runs');
    } finally {
      srv.close();
    }
  });

  await test('R2: callers are keyed by client IP, so each counter PC has its own bucket', () => {
    const key = rateLimits.rateLimitKey({ ip: '192.168.1.40', socket: {} });
    assert.ok(key.startsWith('ip:') && key.includes('192.168.1.40'), key);
    assert.notStrictEqual(key, rateLimits.rateLimitKey({ ip: '192.168.1.41', socket: {} }));
    assert.strictEqual(rateLimits.rateLimitKey({ user: { id: 7 }, ip: '1.2.3.4' }), 'user:7');
  });

  await test('R3: production limits stay above legitimate use and below abuse', () => {
    const L = rateLimits.RATE_LIMITS;
    assert.deepStrictEqual([L.backupOperation.limit, L.backupOperation.windowMs], [10, 15 * 60 * 1000]);
    assert.deepStrictEqual([L.adminOperation.limit, L.adminOperation.windowMs], [30, 60 * 1000]);
    assert.deepStrictEqual([L.voiceOperation.limit, L.voiceOperation.windowMs], [600, 60 * 1000]);
    assert.deepStrictEqual([L.healthCheck.limit, L.healthCheck.windowMs], [1200, 60 * 1000]);
    assert.deepStrictEqual([L.printOperation.limit, L.printOperation.windowMs], [300, 60 * 1000]);
    assert.deepStrictEqual([L.mediaStream.limit, L.mediaStream.windowMs], [1200, 60 * 1000]);
  });

  await test('R5: server.js imports the limiters before the first route that uses them', () => {
    const src = read('backend/server.js');
    const importAt = src.indexOf('require("./middleware/routeRateLimits")');
    const firstUse = src.search(/app\.(get|post|put|patch|delete)\([^\n]*(healthCheck|printOperation|adminOperation|voiceOperation)Limiter/);
    assert.ok(importAt >= 0 && firstUse > importAt, 'limiter import must precede the first route using it (const TDZ at startup)');
  });

  await test('R4: every code-scanning flagged route runs its limiter before authentication', () => {
    const expect = [
      ['backend/routes/backup.js', /router\.post\('\/create', backupOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/routes/backup.js', /router\.post\('\/verify', backupOperationLimiter, authenticateToken, requireAdmin, upload\.single/],
      ['backend/routes/backup.js', /router\.post\('\/restore', backupOperationLimiter, authenticateToken, requireAdmin, upload\.single/],
      ['backend/routes/sync.js', /router\.post\('\/reconcile-departments', adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/routes/system.js', /router\.post\('\/offline-mode', adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.post\("\/api\/voice\/generate", voiceOperationLimiter, authenticateToken,/],
      ['backend/server.js', /app\.post\("\/api\/voice\/retry-announcement", voiceOperationLimiter, authenticateToken,/],
      ['backend/server.js', /app\.delete\("\/api\/voice-queue\/clear", adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.delete\("\/api\/queue\/clear\/:counterId", adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.delete\("\/api\/queue\/clear-history", adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.get\("\/api\/debug\/users", adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.get\("\/api\/debug\/routes", adminOperationLimiter, authenticateToken, requireAdmin,/],
      ['backend/server.js', /app\.get\("\/api\/health", healthCheckLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-ticket", printOperationLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-jobs\/reserve", printOperationLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-jobs\/:jobId\/complete", printOperationLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-jobs\/:jobId\/reconcile", printOperationLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-ticket\/reconcile", printOperationLimiter, async/],
      ['backend/server.js', /app\.post\("\/api\/print-receipt-html", printOperationLimiter, async/],
      ['backend/routes/media.js', /router\.get\('\/:id\/stream', mediaStreamLimiter, async/],
      ['backend/routes/media.js', /router\.get\('\/stream\/:filename', mediaStreamLimiter, async/],
    ];
    for (const [file, re] of expect) {
      assert.ok(re.test(read(file)), `${file} missing limiter: ${re}`);
    }
  });

  // ------------------------------------------------- ReDoS (js/polynomial-redos)
  await test('D1: Head Office endpoint trailing-slash trim is linear-time and regex-free', () => {
    // Normalise line endings: Windows CI checkouts use CRLF (core.autocrlf).
    const src = read('backend/services/headOfficeSyncPublisher.js').replace(/\r\n/g, '\n');
    assert.ok(!/\.replace\(\/\\\/\+\$\/,/.test(src), 'headOfficeSyncPublisher.js must not trim with /\\/+$/');
    const fnSrc = src.match(/function trimTrailingSlashes\(value\) \{[\s\S]*?\n\}\n/);
    assert.ok(fnSrc, 'trimTrailingSlashes helper must exist');
    const trim = new Function(fnSrc[0] + 'return trimTrailingSlashes;')();
    for (const c of ['https://h.example/functions/v1///', 'https://h.example/', '/', '', 'abc']) {
      assert.strictEqual(trim(c), c.replace(/\/+$/, ''), c);
    }
    const started = Date.now();
    trim('/'.repeat(5000000) + 'x');
    assert.ok(Date.now() - started < 1000, 'must stay linear on adversarial input');
  });

  await test('H1: revoked-credential fingerprint uses scrypt with a per-process salt, not a fast hash', () => {
    const src = read('backend/services/headOfficeSyncPublisher.js').replace(/\r\n/g, '\n');
    const fn = src.match(/function credentialFingerprint\(apiKey\) \{[\s\S]*?\n\}/);
    assert.ok(fn, 'credentialFingerprint must exist');
    assert.ok(/scryptSync\(String\(apiKey\), CREDENTIAL_FINGERPRINT_SALT, 32\)/.test(fn[0]), 'must use scrypt with the process salt');
    assert.ok(!/createHash\(|createHmac\(/.test(fn[0]), 'must not use a fast digest for the API key');
    assert.ok(/const CREDENTIAL_FINGERPRINT_SALT = require\('crypto'\)\.randomBytes\(16\);/.test(src), 'salt must be random per process');
  });

  await test('P1: branchVault pins Windows PowerShell 5.1 to its own module path', () => {
    const src = read('backend/services/branchVault.js').replace(/\r\n/g, '\n');
    const fn = src.match(/function getScrubbedChildEnv\(\) \{[\s\S]*?\n\}/)[0];
    assert.ok(/clean\.PSModulePath = \[/.test(fn), 'PSModulePath must be pinned for child PowerShell');
    assert.ok(/'WindowsPowerShell', 'v1\.0', 'Modules'/.test(fn), 'must include the 5.1 system module folder');
    assert.ok(!/Documents|USERPROFILE/.test(fn), 'must not include user-writable module folders');
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed === 0 ? 0 : 1);
})();
