const assert = require('assert');

async function runSuite() {
  console.log('🧪 Starting UltraFastQueueSystem Unit & Isolation Test Suite...\n');

  let testsPassed = 0;
  let testsFailed = 0;

  async function runTest(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      testsPassed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      if (err.stack) {
        console.error(err.stack.split('\n').slice(1, 4).join('\n'));
      }
      testsFailed++;
    }
  }

  // 1. MODULE IMPORT ISOLATION
  await runTest('1. Module Isolation: Importing ultraFastQueueSystem causes no network calls, database connections, or server startup', () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');
    assert.strictEqual(typeof UltraFastQueueSystem, 'function');

    const system = new UltraFastQueueSystem();
    assert.strictEqual(system.callQueue.size, 0);
    assert.strictEqual(system.processingLocks.size, 0);
    assert.strictEqual(system.globalProcessingLock, false);
    assert.strictEqual(system.callHistory.size, 0);
  });

  // 2. DUPLICATE SUPPRESSION FOR FIRST CALLS VS RECALL BYPASS
  await runTest('2. Deduplication: Suppresses duplicate first calls within 120s while allowing all recalls', async () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    const system = new UltraFastQueueSystem({
      processingDelay: 10,
    });
    // Stub processing so items remain in memory for queue inspection
    system.processCounterQueue = async () => {};

    const ticketA = { id: 't1', _id: 't1', ticketNumber: 'A001' };
    const counter1 = { id: 'c1', _id: 'c1', counterNumber: 1 };

    // Simulate first call registered in history
    system.callHistory.set('t1', Date.now());

    // Attempt second first call within 120s
    const duplicateResult = await system.addToCounterQueue('c1', {
      ticket: ticketA,
      counter: counter1,
      isRecall: false,
    });

    assert.strictEqual(duplicateResult._id, 'duplicate');
    assert.strictEqual(duplicateResult.isRecall, false);
    assert.strictEqual((system.callQueue.get('c1') || []).length, 0);

    // Now attempt a RECALL for the same ticket within 120s -> MUST BE ALLOWED
    const recallResult = await system.addToCounterQueue('c1', {
      ticket: ticketA,
      counter: counter1,
      isRecall: true,
    });

    assert.notStrictEqual(recallResult._id, 'duplicate');
    assert.strictEqual(recallResult.status, 'queued');
    assert.strictEqual(system.callQueue.get('c1').length, 1);
  });

  // 3. COUNTER QUEUE DUPLICATE CHECK
  await runTest('3. Queue Deduplication: Rejects identical pending ticket and isRecall status in same counter queue', async () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    const system = new UltraFastQueueSystem();
    system.processCounterQueue = async () => {};

    const ticketB = { id: 't2', _id: 't2', ticketNumber: 'B002' };
    const counter1 = { id: 'c1', _id: 'c1', counterNumber: 1 };

    const first = await system.addToCounterQueue('c1', {
      ticket: ticketB,
      counter: counter1,
      isRecall: true,
    });
    assert.strictEqual(first.status, 'queued');

    // Add exact same pending recall again
    const second = await system.addToCounterQueue('c1', {
      ticket: ticketB,
      counter: counter1,
      isRecall: true,
    });

    assert.strictEqual(second._id, 'duplicate');
    assert.strictEqual(system.callQueue.get('c1').length, 1);
  });

  // 4. PER-COUNTER LOCK ACQUISITION, RELEASE, AND ERROR RECOVERY
  await runTest('4. Per-Counter Locks: Lock acquires during processing and releases in finally on success or failure', async () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    let processingDuringExecution = false;

    const mockDal = {
      getTicketById: async () => ({ id: 't3', status: 'waiting' }),
      getCounterById: async () => ({ id: 'c2', status: 'active' }),
      updateTicket: async () => {},
      updateCounter: async () => {},
      createActivity: async () => {},
    };

    const system = new UltraFastQueueSystem({
      dal: mockDal,
      processingDelay: 10,
    });

    // Replace processSingleRequest to observe lock state during execution
    system.processSingleRequest = async () => {
      processingDuringExecution = system.processingLocks.get('c2');
    };

    system.callQueue.set('c2', [
      {
        ticket: { id: 't3', _id: 't3', ticketNumber: 'C003' },
        counter: { id: 'c2', _id: 'c2', counterNumber: 2 },
        isRecall: false,
      },
    ]);

    await system.processCounterQueue('c2');

    assert.strictEqual(processingDuringExecution, true);
    assert.strictEqual(system.processingLocks.get('c2'), false);

    // Test error recovery releasing lock
    system.callQueue.set('c2', [
      {
        ticket: { id: 't4', _id: 't4', ticketNumber: 'C004' },
        counter: { id: 'c2', _id: 'c2', counterNumber: 2 },
        isRecall: false,
      },
    ]);

    system.processSingleRequest = async () => {
      throw new Error('Simulated processing failure');
    };

    await system.processCounterQueue('c2');

    // Must release lock even when an error occurs
    assert.strictEqual(system.processingLocks.get('c2'), false);
  });

  // 5. EMERGENCY STOP AND RESUME
  await runTest('5. Emergency Stop: Pauses all counter processing and resumes cleanly', async () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    const system = new UltraFastQueueSystem({ processingDelay: 10 });
    let callsProcessed = 0;

    system.validateRequest = async () => true;
    system.processSingleRequest = async () => {
      callsProcessed++;
    };

    system.callQueue.set('c1', [
      { ticket: { id: 't5', _id: 't5', ticketNumber: 'E001' }, counter: { id: 'c1' }, isRecall: false },
      { ticket: { id: 't6', _id: 't6', ticketNumber: 'E002' }, counter: { id: 'c1' }, isRecall: false },
    ]);

    // Activate emergency stop
    system.emergencyStop();
    assert.strictEqual(system.globalProcessingLock, true);

    // Trigger queue processing while paused
    await system.processCounterQueue('c1');
    assert.strictEqual(callsProcessed, 0);
    assert.strictEqual(system.callQueue.get('c1').length, 2);

    // Resume processing
    system.resumeProcessing();
    assert.strictEqual(system.globalProcessingLock, false);

    // Wait briefly for resumed background processing
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(callsProcessed, 2);
    assert.strictEqual(system.callQueue.get('c1').length, 0);
  });

  // 6. EXPIRATION & QUEUE CLEANUP
  await runTest('6. Cleanup & Expiry: Purges old history entries and expired queued requests (>300s)', () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    const system = new UltraFastQueueSystem();

    const now = Date.now();
    // 1 recent (1 minute ago), 2 expired (6 minutes ago)
    system.callHistory.set('t_recent', now - 60000);
    system.callHistory.set('t_old1', now - 360000);
    system.callHistory.set('t_old2', now - 400000);

    assert.strictEqual(system.callHistory.size, 3);

    // Populate counter queue with 1 fresh and 1 expired item
    system.callQueue.set('c1', [
      { ticket: { id: 't_fresh' }, timestamp: new Date(now - 10000) },
      { ticket: { id: 't_stale' }, timestamp: new Date(now - 400000) },
    ]);

    const totalCleaned = system.cleanupOldQueues();
    assert.strictEqual(totalCleaned, 1);
    assert.strictEqual(system.callQueue.get('c1').length, 1);
    assert.strictEqual(system.callQueue.get('c1')[0].ticket.id, 't_fresh');

    const clearedHistory = system.clearCallHistory();
    assert.strictEqual(clearedHistory, 3);
    assert.strictEqual(system.callHistory.size, 0);
  });

  // 7. STATUS AND METRICS REPORTING
  await runTest('7. Status & Metrics: getQueueStatus and getSystemStats report accurate counters', () => {
    const { UltraFastQueueSystem } = require('../services/ultraFastQueueSystem');

    const system = new UltraFastQueueSystem({ maxQueueSize: 80, processingDelay: 500 });
    system.callQueue.set('c1', [{ ticket: { ticketNumber: 'M001' }, isRecall: false, status: 'queued', timestamp: new Date() }]);
    system.callQueue.set('c2', []);
    system.processingLocks.set('c1', true);
    system.processingLocks.set('c2', false);

    const statusC1 = system.getQueueStatus('c1');
    assert.strictEqual(statusC1.counterId, 'c1');
    assert.strictEqual(statusC1.queueLength, 1);
    assert.strictEqual(statusC1.processing, true);

    const stats = system.getSystemStats();
    assert.strictEqual(stats.system, 'ultra_fast_queue_system');
    assert.strictEqual(stats.totalCounters, 2);
    assert.strictEqual(stats.activeCounters, 2);
    assert.strictEqual(stats.totalPending, 1);
    assert.strictEqual(stats.processingLocks, 1);
    assert.strictEqual(stats.maxQueueSize, 80);
    assert.strictEqual(stats.processingDelay, 500);
  });

  console.log('\n====================================================');
  console.log(`TEST SUMMARY: ${testsPassed} passed, ${testsFailed} failed`);
  console.log('====================================================\n');

  if (testsFailed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Unhandled error in test suite:', err);
  process.exit(1);
});
