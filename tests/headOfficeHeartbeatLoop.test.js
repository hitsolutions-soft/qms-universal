/**
 * Head Office heartbeat loop — 5-second, non-overlapping, authenticated heartbeat.
 *
 * Pure unit test with deterministic fake timers (no network, no database):
 *   1. Heartbeats fire every 5 s while the branch is configured.
 *   2. A slow heartbeat never overlaps the next one; the following heartbeat is
 *      armed only after the previous settles (fixed-rate, non-overlapping).
 *   3. stop() during an in-flight heartbeat prevents any further heartbeats,
 *      and start() stays idempotent while a heartbeat is in flight.
 *   4. The heartbeat request uses the 4 s heartbeat timeout (event batches keep 15 s)
 *      and is an authenticated empty batch to branch-sync-ingest.
 *   5. Event synchronization is not triggered by routine heartbeats.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const publisherPath = path.join(__dirname, '..', 'backend', 'services', 'headOfficeSyncPublisher.js');
const branchVault = require(path.join(__dirname, '..', 'backend', 'services', 'branchVault.js'));
const { HeadOfficeSyncPublisher } = require(publisherPath);

function installFakeTimers() {
  let nowMs = 1_700_000_000_000;
  let nextId = 1;
  const tasks = new Map();
  const orig = {
    now: Date.now,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
  };

  Date.now = () => nowMs;
  global.setTimeout = (fn, delay = 0, ...args) => {
    const id = { fakeTimerId: nextId++ };
    tasks.set(id, { id, fn, args, runAt: nowMs + Math.max(0, Number(delay) || 0), intervalMs: null });
    return id;
  };
  global.clearTimeout = (id) => tasks.delete(id);
  global.setInterval = (fn, delay = 0, ...args) => {
    const id = { fakeTimerId: nextId++ };
    const ms = Math.max(1, Number(delay) || 1);
    tasks.set(id, { id, fn, args, runAt: nowMs + ms, intervalMs: ms });
    return id;
  };
  global.clearInterval = (id) => tasks.delete(id);

  async function flush(rounds = 10) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((resolve) => orig.setTimeout(resolve, 0));
    }
  }

  async function advanceBy(ms) {
    const target = nowMs + ms;
    for (;;) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (task.runAt <= target && (!earliest || task.runAt < earliest.runAt)) earliest = task;
      }
      if (!earliest) break;
      nowMs = Math.max(nowMs, earliest.runAt);
      if (earliest.intervalMs !== null) earliest.runAt = nowMs + earliest.intervalMs;
      else tasks.delete(earliest.id);
      earliest.fn(...earliest.args);
      await flush();
    }
    nowMs = Math.max(nowMs, target);
    await flush();
  }

  function restore() {
    Date.now = orig.now;
    global.setTimeout = orig.setTimeout;
    global.clearTimeout = orig.clearTimeout;
    global.setInterval = orig.setInterval;
    global.clearInterval = orig.clearInterval;
    tasks.clear();
  }

  return { advanceBy, restore, now: () => nowMs };
}

function makePublisher() {
  const pub = new HeadOfficeSyncPublisher();
  pub.isConfigured = () => true;
  pub._isExecutionBlocked = () => false;
  pub._scheduleNextSync = () => {
    pub._syncTimer = pub._syncTimer || { fakeSyncTimer: true };
  };
  pub._clearSyncTimer = () => {
    pub._syncTimer = null;
  };
  return pub;
}

const results = [];
async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ FAIL: ${name}\n      ${err && err.stack ? err.stack : err}`);
  }
}

(async () => {
  console.log('\n Head Office heartbeat loop (5 s, non-overlapping)\n');

  await runTest('1. Heartbeat fires every 5 seconds', async () => {
    const clock = installFakeTimers();
    const pub = makePublisher();
    let calls = 0;
    pub.checkConnectivity = async () => {
      calls++;
      return true;
    };
    try {
      pub._isOnline = true;
      pub.start(5000, { skipInitialSync: true });
      await clock.advanceBy(4999);
      assert.strictEqual(calls, 0);
      await clock.advanceBy(1);
      assert.strictEqual(calls, 1);
      await clock.advanceBy(5000 * 11);
      assert.strictEqual(calls, 12, 'Exactly one heartbeat per 5 s for one minute');
    } finally {
      pub.stop();
      clock.restore();
    }
  });

  await runTest('2. Slow heartbeats never overlap and the next is armed only after settling', async () => {
    const clock = installFakeTimers();
    const pub = makePublisher();
    let inFlight = 0;
    let maxInFlight = 0;
    const starts = [];
    const ends = [];
    pub.checkConnectivity = () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      starts.push(clock.now());
      return new Promise((resolve) => {
        // Each heartbeat takes 12 s (longer than the 5 s interval)
        global.setTimeout(() => {
          inFlight--;
          ends.push(clock.now());
          resolve(true);
        }, 12_000);
      });
    };
    try {
      pub._isOnline = true;
      pub.start(5000, { skipInitialSync: true });
      await clock.advanceBy(60_000);
      assert.strictEqual(maxInFlight, 1, 'Heartbeats must never overlap');
      assert.ok(starts.length >= 4, `Expected several heartbeats, got ${starts.length}`);
      for (let i = 1; i < starts.length; i++) {
        assert.ok(starts[i] >= ends[i - 1] + 250, 'Next heartbeat must start after the previous settled');
      }
    } finally {
      pub.stop();
      clock.restore();
    }
  });

  await runTest('3. stop() during an in-flight heartbeat halts the loop; start() is idempotent', async () => {
    const clock = installFakeTimers();
    const pub = makePublisher();
    let calls = 0;
    let release;
    pub.checkConnectivity = () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    try {
      pub._isOnline = true;
      pub.start(5000, { skipInitialSync: true });
      const firstTimer = pub._probeTimer;
      pub.start(5000, { skipInitialSync: true });
      assert.strictEqual(pub._probeTimer, firstTimer, 'start() must not re-arm a running loop');
      await clock.advanceBy(5000);
      assert.strictEqual(calls, 1);
      assert.notStrictEqual(pub._probeTimer, null, 'Loop must still count as running mid-heartbeat');
      pub.start(5000, { skipInitialSync: true });
      pub.stop();
      release(true);
      await clock.advanceBy(60_000);
      assert.strictEqual(calls, 1, 'No heartbeats after stop()');
      assert.strictEqual(pub._probeTimer, null);
    } finally {
      pub.stop();
      clock.restore();
    }
  });

  await runTest('4. Heartbeat is an authenticated empty batch with a 4 s timeout', async () => {
    const pub = makePublisher();
    const origGetCredentials = branchVault.getCredentials;
    const posts = [];
    branchVault.getCredentials = () => ({
      endpoint: 'https://example.invalid/functions/v1/branch-sync-ingest',
      apiKey: 'inst_live_test_key',
    });
    pub._getWatermarkReconciliationState = async () => ({ schemaState: 'post_055', reconciled: true });
    pub._postBatchToEndpoint = async (creds, events, options) => {
      posts.push({ creds, events, options });
      return { statusCode: 200, body: { success: true, server_time: new Date().toISOString(), heartbeat_interval_seconds: 5 } };
    };
    try {
      const online = await pub.checkConnectivity();
      assert.strictEqual(online, true);
      assert.strictEqual(posts.length, 1);
      assert.deepStrictEqual(posts[0].events, []);
      assert.strictEqual(posts[0].creds.apiKey, 'inst_live_test_key');
      assert.strictEqual(posts[0].options.protocolVersion, 2);
      assert.strictEqual(posts[0].options.timeoutMs, 4000);
      assert.ok(pub._lastHeartbeatAt, 'Successful heartbeat records lastHeartbeatAt');
    } finally {
      branchVault.getCredentials = origGetCredentials;
      pub.stop();
    }
  });

  await runTest('5. Routine heartbeats while online do not trigger event synchronization', async () => {
    const clock = installFakeTimers();
    const pub = makePublisher();
    const syncRequests = [];
    pub._scheduleNextSync = (_epoch, delay) => {
      syncRequests.push(delay);
      pub._syncTimer = pub._syncTimer || { fakeSyncTimer: true };
    };
    pub.checkConnectivity = async () => true;
    try {
      pub._isOnline = true;
      pub.start(5000, { skipInitialSync: true });
      const initial = syncRequests.length;
      await clock.advanceBy(30_000);
      assert.strictEqual(syncRequests.length, initial, 'Heartbeats must not schedule event sync while online');
      // Connectivity restored (offline -> online) still drains the offline outbox immediately.
      pub._isOnline = false;
      await clock.advanceBy(5000);
      assert.deepStrictEqual(syncRequests.slice(initial), [0]);
    } finally {
      pub.stop();
      clock.restore();
    }
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n Summary: ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
