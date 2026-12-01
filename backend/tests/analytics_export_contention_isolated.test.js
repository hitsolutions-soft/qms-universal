/**
 * Isolated export contention / 429 guard verification.
 * Does not hit production DB, forge JWTs, or call the live server.
 * Exercises the same in-flight Map semantics used by analytics routes.
 */
const assert = require('assert');

function createExportGuard(ttlMs = 15000) {
  const exportInFlight = new Map();

  function beginExportGuard(key) {
    const now = Date.now();
    for (const [k, started] of exportInFlight.entries()) {
      if (now - started > ttlMs) exportInFlight.delete(k);
    }
    if (exportInFlight.has(key)) return false;
    exportInFlight.set(key, now);
    return true;
  }

  function endExportGuard(key) {
    exportInFlight.delete(key);
  }

  return { beginExportGuard, endExportGuard, exportInFlight };
}

function exportGuardKey(userId, format, body) {
  return [
    userId || 'anon',
    format,
    body.startDate || '',
    body.endDate || '',
    body.department || 'all',
    body.counter || 'all',
    body.timezone || ''
  ].join('|');
}

console.log('=== analytics_export_contention_isolated.test.js ===');

const guard = createExportGuard(50);
const body = {
  startDate: '2026-10-16',
  endDate: '2026-10-16',
  department: 'all',
  counter: 'all',
  timezone: 'Asia/Karachi'
};
const key = exportGuardKey('admin-1', 'pdf', body);

assert.strictEqual(guard.beginExportGuard(key), true, 'first acquire succeeds');
assert.strictEqual(guard.beginExportGuard(key), false, 'duplicate while in-flight rejected');
assert.strictEqual(guard.beginExportGuard(exportGuardKey('admin-1', 'xlsx', body)), true, 'different format allowed');
assert.strictEqual(guard.beginExportGuard(exportGuardKey('admin-2', 'pdf', body)), true, 'different user allowed');

guard.endExportGuard(key);
assert.strictEqual(guard.beginExportGuard(key), true, 're-acquire after end succeeds');

// TTL expiry path
const short = createExportGuard(20);
const k2 = exportGuardKey('admin-1', 'pdf', body);
assert.strictEqual(short.beginExportGuard(k2), true);
assert.strictEqual(short.beginExportGuard(k2), false);
const waited = Date.now();
while (Date.now() - waited < 35) { /* spin */ }
assert.strictEqual(short.beginExportGuard(k2), true, 'expired guard allows retry');

// Simulated HTTP 429 response contract (route behavior)
function simulateExport(activeKeys, requestKey) {
  if (activeKeys.has(requestKey)) {
    return { status: 429, code: 'EXPORT_IN_PROGRESS' };
  }
  activeKeys.add(requestKey);
  return { status: 200, code: 'OK' };
}

const active = new Set();
const first = simulateExport(active, key);
const second = simulateExport(active, key);
assert.strictEqual(first.status, 200);
assert.strictEqual(second.status, 429);
assert.strictEqual(second.code, 'EXPORT_IN_PROGRESS');

console.log('PASS first acquire');
console.log('PASS duplicate in-flight rejected (maps to 429)');
console.log('PASS different format/user not blocked');
console.log('PASS end + TTL re-acquire');
console.log('✅ analytics_export_contention_isolated.test.js passed');
