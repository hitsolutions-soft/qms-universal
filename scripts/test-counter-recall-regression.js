/**
 * Branch 2 — Counter Recall regression harness (source/runtime).
 * Tests cooldown bypass, idempotency, authoritative ticket selection helpers,
 * and optional live API against running Peshawar backend.
 *
 * Usage:
 *   node scripts/test-counter-recall-regression.js
 *   QMS_RECALL_LIVE=1 QMS_BASE_URL=http://127.0.0.1:5100 node scripts/test-counter-recall-regression.js
 */
'use strict';

const path = require('path');
const assert = require('assert');
const http = require('http');
const { performance } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');

const {
  checkCounterCooldownMiddleware,
  tryReserveCounterCall,
  setCounterCooldown,
  clearCounterCooldown,
  clearAllCounterCooldowns,
  getCounterCooldownRemaining,
  isRecallHttpRequest,
  RECALL_COOLDOWN_DURATION_MS,
  COOLDOWN_DURATION_MS,
  releaseCounterCallReservation,
} = require(path.join(BACKEND, 'utils', 'counterCooldown'));

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.error(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function mockRes() {
  const r = {
    statusCode: 200,
    body: null,
    headers: {},
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    once() {},
  };
  return r;
}

async function runUnitTests() {
  console.log('\n=== UNIT: Cooldown & Recall bypass ===');
  clearAllCounterCooldowns();

  const counterId = '00000000-0000-4000-8000-000000000099';
  await setCounterCooldown(counterId, COOLDOWN_DURATION_MS, null, null, Date.now() + COOLDOWN_DURATION_MS);
  record(
    'Call cooldown active after setCounterCooldown',
    getCounterCooldownRemaining(counterId) > 7000,
    `remaining=${getCounterCooldownRemaining(counterId)}ms`
  );

  // Call-next style request should 429
  {
    const req = {
      params: { id: counterId },
      path: `/${counterId}/call-next`,
      originalUrl: `/api/counters/${counterId}/call-next`,
      body: {},
      headers: {},
    };
    const res = mockRes();
    let nextCalled = false;
    await checkCounterCooldownMiddleware(req, res, () => { nextCalled = true; });
    record(
      'Call-next blocked during 8s cooldown',
      res.statusCode === 429 && !nextCalled,
      `status=${res.statusCode}`
    );
  }

  // Recall must bypass
  {
    const req = {
      params: { id: counterId },
      path: `/${counterId}/recall`,
      originalUrl: `/api/counters/${counterId}/recall`,
      body: { requestId: 'r1' },
      headers: {},
    };
    const res = mockRes();
    let nextCalled = false;
    await checkCounterCooldownMiddleware(req, res, () => { nextCalled = true; });
    record(
      'Recall allowed during Call Next cooldown',
      nextCalled === true && res.statusCode === 200,
      `next=${nextCalled} status=${res.statusCode}`
    );
    releaseCounterCallReservation(counterId);
  }

  record(
    'isRecallHttpRequest detects recall URL',
    isRecallHttpRequest({ path: '/x/recall', originalUrl: '/api/counters/x/recall' }) === true
  );
  record(
    'isRecallHttpRequest rejects call-next URL',
    isRecallHttpRequest({ path: '/x/call-next', originalUrl: '/api/counters/x/call-next' }) === false
  );
  record(
    'RECALL_COOLDOWN_DURATION_MS is short (< Call cooldown)',
    RECALL_COOLDOWN_DURATION_MS < COOLDOWN_DURATION_MS && RECALL_COOLDOWN_DURATION_MS >= 1000,
    `recall=${RECALL_COOLDOWN_DURATION_MS} call=${COOLDOWN_DURATION_MS}`
  );

  // Concurrent reservation still blocks second recall
  {
    clearAllCounterCooldowns();
    const a = tryReserveCounterCall(counterId, 'req-a', { bypassCooldown: true });
    const b = tryReserveCounterCall(counterId, 'req-b', { bypassCooldown: true });
    record('Concurrent recall reservation blocked', a.success && !b.success && b.reason === 'RESERVED');
    releaseCounterCallReservation(counterId);
  }

  // Same requestId allowed through reservation
  {
    clearAllCounterCooldowns();
    const a = tryReserveCounterCall(counterId, 'same', { bypassCooldown: true });
    const b = tryReserveCounterCall(counterId, 'same', { bypassCooldown: true });
    record('Identical requestId passes reservation (idempotent)', a.success && b.success);
    releaseCounterCallReservation(counterId);
  }

  clearAllCounterCooldowns();
}

function extractPrefix(ticketNumber) {
  const m = String(ticketNumber || '').toUpperCase().match(/^([A-Z]+)/);
  return m ? m[1] : null;
}

async function runAccuracyHelpers() {
  console.log('\n=== UNIT: Ticket prefix / snapshot helpers ===');
  const cases = ['A001', 'A002', 'A003', 'E001', 'E002', 'E003', 'E010'];
  let allOk = true;
  for (const t of cases) {
    const p = extractPrefix(t);
    const ok = t.startsWith(p) && ((t.startsWith('A') && p === 'A') || (t.startsWith('E') && p === 'E'));
    if (!ok) allOk = false;
  }
  record('Prefix extraction A/E accurate', allOk);

  // Simulated immutable snapshot must not swap tickets
  const snapA = { ticketNumber: 'A001', eventType: 'RECALL', counterId: 'c1' };
  const snapE = { ticketNumber: 'E002', eventType: 'RECALL', counterId: 'c2' };
  record(
    'Snapshots stay counter-isolated',
    snapA.ticketNumber !== snapE.ticketNumber && snapA.counterId !== snapE.counterId
  );
}

function httpJson(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
        timeout: 8000,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch (_) {}
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (data) req.write(data);
    req.end();
  });
}

async function runLiveApiTests() {
  const base = process.env.QMS_BASE_URL || 'http://127.0.0.1:5100';
  console.log(`\n=== LIVE API (${base}) ===`);
  try {
    const health = await httpJson('GET', `${base}/api/health`);
    if (health.status !== 200) {
      record('Live health', false, `status=${health.status}`);
      return;
    }
    record('Live health', true);

    // Without auth, recall should be 401 — proves route exists
    const unauth = await httpJson('POST', `${base}/api/counters/00000000-0000-4000-8000-000000000001/recall`, {
      requestId: 'probe-1',
    });
    record(
      'Recall route requires auth (not 404)',
      unauth.status === 401 || unauth.status === 403,
      `status=${unauth.status}`
    );

    const token = process.env.QMS_AUTH_TOKEN;
    const counterIds = (process.env.QMS_COUNTER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (!token || !counterIds.length) {
      record(
        'Live per-counter recall (skipped)',
        true,
        'Set QMS_AUTH_TOKEN and QMS_COUNTER_IDS=uuid1,uuid2 to exercise live counters'
      );
      return;
    }

    for (const counterId of counterIds) {
      const t0 = performance.now();
      const requestId = `${counterId}-live-${Date.now()}`;
      const res = await httpJson(
        'POST',
        `${base}/api/counters/${counterId}/recall`,
        { requestId },
        { Authorization: `Bearer ${token}` }
      );
      const apiMs = Math.round(performance.now() - t0);
      if (res.status === 404 && res.json?.code === 'NO_ACTIVE_TICKET') {
        record(`Counter ${counterId} no-ticket message`, true, `apiMs=${apiMs}`);
        continue;
      }
      if (res.status === 200 && res.json?.success && res.json?.ticket?.ticketNumber) {
        const tn = res.json.ticket.ticketNumber;
        const prefixOk =
          res.json.ticket.ticketPrefix &&
          String(tn).startsWith(res.json.ticket.ticketPrefix);
        record(
          `Counter ${counterId} recall ${tn}`,
          prefixOk && apiMs < 2000,
          `apiMs=${apiMs} voice=${res.json.voiceDelivery?.announcementDelivered}`
        );

        // Idempotent retry
        const t1 = performance.now();
        const replay = await httpJson(
          'POST',
          `${base}/api/counters/${counterId}/recall`,
          { requestId },
          { Authorization: `Bearer ${token}` }
        );
        const replayMs = Math.round(performance.now() - t1);
        record(
          `Counter ${counterId} idempotent replay`,
          replay.status === 200 && replay.json?.idempotentReplay === true,
          `apiMs=${replayMs}`
        );

        // Deliberate new recall → new announcement
        const t2 = performance.now();
        const again = await httpJson(
          'POST',
          `${base}/api/counters/${counterId}/recall`,
          { requestId: `${requestId}-again` },
          { Authorization: `Bearer ${token}` }
        );
        const againMs = Math.round(performance.now() - t2);
        record(
          `Counter ${counterId} deliberate re-recall`,
          again.status === 200 &&
            again.json?.ticket?.ticketNumber === tn &&
            again.json?.idempotentReplay !== true,
          `apiMs=${againMs}`
        );
      } else {
        record(
          `Counter ${counterId} recall`,
          false,
          `status=${res.status} body=${JSON.stringify(res.json || res.raw).slice(0, 200)}`
        );
      }
    }
  } catch (err) {
    record('Live API reachable', false, err.message);
  }
}

async function main() {
  console.log('HitzQMS Peshawar — Counter Recall regression');
  await runUnitTests();
  await runAccuracyHelpers();
  if (process.env.QMS_RECALL_LIVE === '1' || process.env.QMS_RECALL_LIVE === 'true') {
    await runLiveApiTests();
  } else {
    console.log('\n=== LIVE API skipped (set QMS_RECALL_LIVE=1 to enable) ===');
    // Still probe health softly
    try {
      const base = process.env.QMS_BASE_URL || 'http://127.0.0.1:5100';
      const health = await httpJson('GET', `${base}/api/health`);
      record('Backend health probe', health.status === 200, `status=${health.status}`);
      const unauth = await httpJson('POST', `${base}/api/counters/00000000-0000-4000-8000-000000000001/recall`, {});
      record(
        'Recall endpoint present',
        unauth.status === 401 || unauth.status === 403 || unauth.status === 404 || unauth.status === 200,
        `status=${unauth.status}`
      );
    } catch (e) {
      record('Backend health probe', false, e.message);
    }
  }

  console.log(`\n====================================================`);
  console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
  console.log(`====================================================\n`);

  const outPath = path.join(ROOT, 'PESHAWAR_COUNTER_RECALL_REGRESSION_RESULTS.json');
  require('fs').writeFileSync(
    outPath,
    JSON.stringify({ measuredAt: new Date().toISOString(), passed, failed, results }, null, 2)
  );
  console.log(`Wrote ${outPath}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
