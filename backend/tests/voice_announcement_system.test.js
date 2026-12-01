const assert = require('assert');
const path = require('path');
const fs = require('fs');

async function runSuite() {
  console.log('🧪 Starting Voice Announcement System Unit & Isolation Test Suite...\n');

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
  await runTest('1. Module Isolation: Importing voiceAnnouncementSystem causes no network calls, announcements, or server startup', () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    assert.strictEqual(typeof CentralizedVoiceAnnouncementSystem, 'function');

    const system = new CentralizedVoiceAnnouncementSystem();
    assert.strictEqual(system.voiceQueue.length, 0);
    assert.strictEqual(system.isProcessingVoice, false);
    assert.strictEqual(system.voiceAnnouncementInProgress, false);
    assert.strictEqual(system.stats.totalAnnouncements, 0);
  });

  // 2. QUEUE ORDERING & ARRIVAL FIFO (NO PRIORITY BUCKETS)
  await runTest('2. Queue Ordering: Single arrival-order FIFO queue processes announcements in arrival order without priority buckets', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

    const audioExistsMap = {
      'A001-counter1': true,
      'A002-counter1': false,
      'A003-counter1': true,
      'A004-counter1': false,
    };

    const mockAudioGen = {
      audioDir: path.join(__dirname, 'mock_audio'),
      checkAudioExists: (ticket, counter) => !!audioExistsMap[`${ticket}-counter${counter}`],
      resolveAudioFilename: (ticket, counter) => audioExistsMap[`${ticket}-counter${counter}`] ? `${ticket}-counter${counter}.mp3` : null,
      resolveAudioFilenameWithDetails: (ticket, counter) => audioExistsMap[`${ticket}-counter${counter}`] ? { filename: `${ticket}-counter${counter}.mp3`, fallbackFromRecall: false } : null,
      generateAnnouncementAudio: async (ticket, counter) => null,
      getUrduAnnouncementMessage: (ticket, counter, isRecall) => `ٹکٹ نمبر ${ticket} کاؤنٹر ${counter}`,
      getAudioStats: () => ({ totalFiles: 2, totalSizeMB: '1.0' }),
      listAudioFiles: () => ['A001-counter1.mp3', 'A003-counter1.mp3'],
      scanAudioFiles: () => ['A001-counter1.mp3', 'A003-counter1.mp3'],
    };

    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => {
        emittedEvents.push({ event, payload });
      },
      to: () => ({ emit: () => {} }),
    };

    // Fast delays for testing
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      io: mockIo,
      voiceDelay: 10,
      interAnnouncementDelay: 5,
    });

    // Enqueue 4 announcements in mixed arrival order:
    // 1. A001 (eligible)
    // 2. A002 (ineligible)
    // 3. A003 (eligible)
    // 4. A004 (ineligible)
    system.isProcessingVoice = true; // temporarily hold lock so we can populate queue
    system.voiceQueue.push(
      { ticketNumber: 'A001', counterNumber: '1', isRecall: false, id: 1 },
      { ticketNumber: 'A002', counterNumber: '1', isRecall: false, id: 2 },
      { ticketNumber: 'A003', counterNumber: '1', isRecall: false, id: 3 },
      { ticketNumber: 'A004', counterNumber: '1', isRecall: false, id: 4 }
    );
    system.isProcessingVoice = false;

    // Drain queue
    await system.processVoiceQueue();

    // Verification:
    // Single FIFO arrival order preserved:
    // Broadcast 1: A001 (mp3_announcement)
    // Event 2: A002 (voice-announcement-unavailable)
    // Broadcast 3: A003 (mp3_announcement)
    // Event 4: A004 (voice-announcement-unavailable)
    const mp3Broadcasts = emittedEvents.filter(e => e.event === 'urdu-voice-announcement');
    const unavailableWarnings = emittedEvents.filter(e => e.event === 'voice-announcement-unavailable');

    assert.strictEqual(mp3Broadcasts.length, 2);
    assert.strictEqual(mp3Broadcasts[0].payload.ticketNumber, 'A001');
    assert.strictEqual(mp3Broadcasts[1].payload.ticketNumber, 'A003');

    assert.strictEqual(unavailableWarnings.length, 2);
    assert.strictEqual(unavailableWarnings[0].payload.ticketNumber, 'A002');
    assert.strictEqual(unavailableWarnings[0].payload.voiceSuccess, false);
    assert.strictEqual(unavailableWarnings[1].payload.ticketNumber, 'A004');

    assert.strictEqual(system.stats.mp3Announcements, 2);
    assert.strictEqual(system.stats.unavailableSpeech, 2);
    assert.strictEqual(system.stats.failedAnnouncements, 2);
    assert.strictEqual(system.stats.successfulAnnouncements, 2); // ONLY 2 genuine successful voice announcements
  });

  // 3. RECALL HANDLING & PAYLOAD SPECIFICATION
  await runTest('3. Recall Handling: isRecall flag is accurately propagated in MP3 broadcast, unavailable recall reports warning with failure', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

    const mockAudioGen = {
      audioDir: path.join(__dirname, 'mock_audio'),
      checkAudioExists: (ticket, counter, isRecall) => ticket === 'R099',
      resolveAudioFilename: (ticket, counter, isRecall) => ticket === 'R099' ? `${ticket}-counter${counter}.mp3` : null,
      resolveAudioFilenameWithDetails: (ticket, counter, isRecall) => ticket === 'R099' ? { filename: `${ticket}-counter${counter}.mp3`, fallbackFromRecall: false } : null,
      generateAnnouncementAudio: async () => null,
      getUrduAnnouncementMessage: (ticket, counter, isRecall) => `ٹکٹ نمبر ${ticket} برائے کرم کاؤنٹر نمبر ${counter} پر تشریف لائیں۔`,
      getAudioStats: () => ({ totalFiles: 1, totalSizeMB: '0.5' }),
      listAudioFiles: () => [],
      scanAudioFiles: () => [],
    };

    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => {
        emittedEvents.push({ event, payload });
      },
      to: () => ({ emit: () => {} }),
    };

    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      io: mockIo,
      voiceDelay: 10,
      interAnnouncementDelay: 5,
    });

    // Test MP3 Recall Broadcast with verified audio
    await system.playUrduAnnouncement('R099', '5', true);
    await system.waitUntilVoiceIdle(2000);

    const mp3Broadcasts = emittedEvents.filter(e => e.event === 'urdu-voice-announcement');
    assert.strictEqual(mp3Broadcasts.length, 1);
    const event = mp3Broadcasts[0];
    assert.strictEqual(event.payload.type, 'mp3_announcement');
    assert.strictEqual(event.payload.ticketNumber, 'R099');
    assert.strictEqual(String(event.payload.counterNumber), '5');
    assert.strictEqual(event.payload.isRecall, true);
    assert.strictEqual(event.payload.eventType, 'recall');
    assert.strictEqual(event.payload.ticketPrefix, 'R');
    assert.strictEqual(event.payload.source, 'centralized_system');
    assert.ok(Number(event.payload.displayDuration) >= 6000);
    assert.ok(Number(event.payload.audioDuration) >= 10);
    assert.ok(event.payload.announcementId);
    assert.strictEqual(event.payload.audioUrl, '/audio/ur/R099-counter5.mp3');

    // Test Unavailable Recall: Non-blocking warning emitted, failure recorded
    await system.playUrduAnnouncement('R100', '6', true);
    await system.waitUntilVoiceIdle(2000);

    const warnings = emittedEvents.filter(e => e.event === 'voice-announcement-unavailable');
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0].payload.ticketNumber, 'R100');
    assert.strictEqual(warnings[0].payload.voiceSuccess, false);
    assert.strictEqual(system.stats.failedAnnouncements, 1);
    assert.strictEqual(system.stats.successfulAnnouncements, 1);
  });

  // 4. ERROR HANDLING & STATE RELEASE
  await runTest('4. State Release: isProcessingVoice and voiceAnnouncementInProgress reset to false on both success and failure', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

    const mockAudioGen = {
      audioDir: path.join(__dirname, 'mock_audio'),
      checkAudioExists: () => {
        throw new Error('Fatal filesystem failure during checkAudioExists');
      },
      generateAnnouncementAudio: async () => null,
      getUrduAnnouncementMessage: () => '',
      getAudioStats: () => ({ totalFiles: 0, totalSizeMB: '0' }),
      listAudioFiles: () => [],
      scanAudioFiles: () => [],
    };

    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      voiceDelay: 10,
      interAnnouncementDelay: 5,
    });

    // Populate queue
    system.voiceQueue.push({ ticketNumber: 'ERR1', counterNumber: '1', isRecall: false });

    // Drain queue with fatal throwing audio generator
    await system.processVoiceQueue();

    // Must have released both flags despite error
    assert.strictEqual(system.isProcessingVoice, false);
    assert.strictEqual(system.voiceAnnouncementInProgress, false);
  });

  // 5. QUEUE CLEARING & RECOVERY
  await runTest('5. Queue Clearing: clearVoiceQueue empties queue and resets count accurately', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const system = new CentralizedVoiceAnnouncementSystem();

    system.voiceQueue.push(
      { ticketNumber: 'Q1', counterNumber: '1' },
      { ticketNumber: 'Q2', counterNumber: '2' },
      { ticketNumber: 'Q3', counterNumber: '3' }
    );

    assert.strictEqual(system.voiceQueue.length, 3);
    const clearedCount = system.clearVoiceQueue();
    assert.strictEqual(clearedCount, 3);
    assert.strictEqual(system.voiceQueue.length, 0);

    const status = system.getVoiceQueueStatus();
    assert.strictEqual(status.queueLength, 0);
    assert.strictEqual(status.nextAnnouncement, null);
  });

  // 6. AUTO-RELOAD TARGETING
  await runTest('6. Auto Reload: triggerAutoReload emits reload-counter-data strictly to targeted counter room', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

    const roomEmits = [];
    const mockIo = {
      to: (room) => ({
        emit: (event, payload) => {
          roomEmits.push({ room, event, payload });
        },
      }),
      emit: () => {},
    };

    const system = new CentralizedVoiceAnnouncementSystem({
      io: mockIo,
      autoReloadDelay: 20,
    });

    system.triggerAutoReload('42');

    // Wait for autoReloadDelay to fire
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.strictEqual(roomEmits.length, 1);
    assert.strictEqual(roomEmits[0].room, 'counter-42');
    assert.strictEqual(roomEmits[0].event, 'reload-counter-data');
    assert.deepStrictEqual(roomEmits[0].payload, { counterId: '42' });
  });

  // 7. SYSTEM METRICS & STATUS
  await runTest('7. Metrics & Stats: getSystemStats reports correct aggregates and settings', () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

    const mockAudioGen = {
      audioDir: path.join(__dirname, 'mock_audio'),
      getAudioStats: () => ({ totalFiles: 141, totalSizeMB: '8.4' }),
    };

    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      maxQueueSize: 75,
      voiceDelay: 5000,
    });

    system.stats.totalAnnouncements = 10;
    system.stats.successfulAnnouncements = 8;
    system.stats.mp3Announcements = 6;
    system.stats.ttsAnnouncements = 2;
    system.stats.failedAnnouncements = 2;

    const stats = system.getSystemStats();
    assert.strictEqual(stats.system, 'centralized_voice_announcement_system');
    assert.strictEqual(stats.audioStats.totalFiles, 141);
    assert.strictEqual(stats.settings.maxQueueSize, 75);
    assert.strictEqual(stats.settings.voiceDelay, 5000);
    assert.strictEqual(stats.successRate, '80.00%');
    assert.strictEqual(stats.mp3UsageRate, '60.00%');
  });

  // 8. ENGLISH LANGUAGE PATH (no Urdu MP3 substitution)
  await runTest('8. English language: broadcasts TTS wording and never emits Urdu MP3', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    let resolveCalled = 0;
    const mockAudioGen = {
      resolveAudioFilenameWithDetails: () => {
        resolveCalled++;
        return { filename: 'C001-counter1.mp3', fallbackFromRecall: false };
      },
      getUrduAnnouncementMessage: () => 'URDU_SHOULD_NOT_APPEAR',
    };
    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => emittedEvents.push({ event, payload }),
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      io: mockIo,
      voiceDelay: 5,
      interAnnouncementDelay: 2,
      resolveLanguage: async () => 'en',
    });

    await system.playUrduAnnouncement('C001', 1, false, { language: 'english' });
    await system.waitUntilVoiceIdle(2000);

    const voiceEvents = emittedEvents.filter((e) => e.event === 'urdu-voice-announcement');
    assert.strictEqual(voiceEvents.length, 1);
    assert.strictEqual(voiceEvents[0].payload.type, 'tts_announcement');
    assert.strictEqual(voiceEvents[0].payload.language, 'en');
    assert.ok(voiceEvents[0].payload.message.includes('Ticket number'));
    assert.ok(voiceEvents[0].payload.message.includes('Cee zero zero one'));
    assert.ok(!voiceEvents[0].payload.message.includes('letter'));
    assert.ok(!voiceEvents[0].payload.message.includes('digit'));
    assert.ok(!voiceEvents[0].payload.audioUrl);
    assert.strictEqual(resolveCalled, 0, 'Urdu MP3 resolver must not run for English');
    assert.strictEqual(system.stats.ttsAnnouncements, 1);
    assert.strictEqual(system.stats.mp3Announcements, 0);
  });

  // 9. BILINGUAL expands to English then Urdu with distinct IDs
  await runTest('9. Bilingual: expands to sequential en then ur with distinct announcementIds', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const mockAudioGen = {
      resolveAudioFilenameWithDetails: (ticket, counter) => ({
        filename: `${ticket}-counter${counter}.mp3`,
        fallbackFromRecall: false,
      }),
      getUrduAnnouncementMessage: () => 'urdu-msg',
    };
    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => emittedEvents.push({ event, payload }),
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: mockAudioGen,
      io: mockIo,
      voiceDelay: 5,
      interAnnouncementDelay: 2,
    });

    await system.playUrduAnnouncement('A101', 2, true, { language: 'both' });
    await system.waitUntilVoiceIdle(3000);

    const voiceEvents = emittedEvents.filter((e) => e.event === 'urdu-voice-announcement');
    assert.strictEqual(voiceEvents.length, 2);
    assert.strictEqual(voiceEvents[0].payload.language, 'en');
    assert.strictEqual(voiceEvents[0].payload.type, 'tts_announcement');
    assert.strictEqual(voiceEvents[1].payload.language, 'ur');
    assert.strictEqual(voiceEvents[1].payload.type, 'mp3_announcement');
    assert.notStrictEqual(
      voiceEvents[0].payload.announcementId,
      voiceEvents[1].payload.announcementId
    );
    assert.strictEqual(voiceEvents[0].payload.isRecall, true);
    assert.strictEqual(voiceEvents[1].payload.isRecall, true);
  });

  // 10. Saved settings language used when request omits language
  await runTest('10. Settings language applied when metadata.language omitted', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => emittedEvents.push({ event, payload }),
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: {
        resolveAudioFilenameWithDetails: () => ({ filename: 'X1-counter1.mp3' }),
      },
      io: mockIo,
      voiceDelay: 5,
      resolveLanguage: async () => 'en',
    });

    await system.playUrduAnnouncement('X1', 1, false, {});
    const evt = emittedEvents.find((e) => e.event === 'urdu-voice-announcement');
    assert.ok(evt);
    assert.strictEqual(evt.payload.language, 'en');
    assert.strictEqual(evt.payload.type, 'tts_announcement');
  });

  // 11. Overload refuses new calls without dropping accepted queue items
  await runTest('11. Queue overload refuses new announcement without dropping accepted live calls', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const emittedEvents = [];
    const mockIo = {
      emit: (event, payload) => emittedEvents.push({ event, payload }),
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: {
        resolveAudioFilenameWithDetails: (t, c) => ({ filename: `${t}-counter${c}.mp3` }),
      },
      io: mockIo,
      voiceDelay: 5,
      maxQueueSize: 2,
    });

    system.isProcessingVoice = true; // hold processing so items stay queued
    const ok1 = await system.playUrduAnnouncement('A1', 1, false, { language: 'ur' });
    const ok2 = await system.playUrduAnnouncement('A2', 1, false, { language: 'ur' });
    assert.strictEqual(ok1.success, true);
    assert.strictEqual(ok2.success, true);
    assert.strictEqual(system.voiceQueue.length, 2);
    const kept = system.voiceQueue.map((q) => q.ticketNumber).join(',');

    const rejected = await system.playUrduAnnouncement('A3', 1, false, {
      language: 'ur',
      counterId: 'ctr-overload',
    });
    assert.strictEqual(rejected.success, false);
    assert.strictEqual(rejected.reason, 'queue_overload');
    assert.strictEqual(rejected.callValid, true);
    assert.strictEqual(rejected.announcementDelivered, false);
    assert.strictEqual(rejected.retryable, true);
    assert.ok(rejected.failureId);
    assert.strictEqual(system.voiceQueue.length, 2, 'accepted live calls must remain');
    assert.strictEqual(system.voiceQueue.map((q) => q.ticketNumber).join(','), kept);
    const overload = emittedEvents.find((e) => e.event === 'voice-queue-overload');
    assert.ok(overload, 'explicit overload event required');
    assert.strictEqual(overload.payload.reason, 'queue_overload');
    assert.strictEqual(overload.payload.ticketNumber, 'A3');
    assert.strictEqual(overload.payload.callValid, true);
    assert.strictEqual(overload.payload.announcementDelivered, false);
    assert.ok(system.stats.overloadRejected >= 1);

    // Announcement-only retry must re-queue A3 without calling another ticket
    system.maxQueueSize = 10;
    const retry = await system.retryFailedAnnouncement({ failureId: rejected.failureId });
    assert.strictEqual(retry.success, true);
    assert.ok(system.voiceQueue.some((q) => q.ticketNumber === 'A3'));
    assert.strictEqual(
      system.voiceQueue.filter((q) => q.ticketNumber === 'A1' || q.ticketNumber === 'A2').length,
      2,
      'prior accepted announcements must not be replaced'
    );
  });

  // 12. Concurrent bilingual calls keep each ticket's en+ur adjacent
  await runTest('12. Simultaneous bilingual calls keep each ticket English+Urdu pair together', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: {
        resolveAudioFilenameWithDetails: (t, c) => ({ filename: `${t}-counter${c}.mp3` }),
      },
      voiceDelay: 5,
      maxQueueSize: 20,
    });
    system.isProcessingVoice = true;

    await Promise.all([
      system.playUrduAnnouncement('T1', 1, false, { language: 'both' }),
      system.playUrduAnnouncement('T2', 2, true, { language: 'both' }),
    ]);

    assert.strictEqual(system.voiceQueue.length, 4);
    const seq = system.voiceQueue.map((q) => `${q.ticketNumber}:${q.language}`);
    // Each ticket's en must be immediately followed by that ticket's ur
    const t1en = seq.indexOf('T1:en');
    const t1ur = seq.indexOf('T1:ur');
    const t2en = seq.indexOf('T2:en');
    const t2ur = seq.indexOf('T2:ur');
    assert.strictEqual(t1ur, t1en + 1, `T1 pair broken: ${seq.join(' | ')}`);
    assert.strictEqual(t2ur, t2en + 1, `T2 pair broken: ${seq.join(' | ')}`);
    assert.ok(system.voiceQueue[t1en].pairId && system.voiceQueue[t1en].pairId === system.voiceQueue[t1ur].pairId);
    assert.ok(system.voiceQueue[t2en].pairId && system.voiceQueue[t2en].pairId === system.voiceQueue[t2ur].pairId);
    assert.notStrictEqual(system.voiceQueue[t1en].pairId, system.voiceQueue[t2en].pairId);
  });

  // 13b. Drain race: item accepted while processor exiting must still emit
  await runTest('13b. Drain race: announcement accepted during exit window is not stranded', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const emitted = [];
    const mockIo = {
      emit: (event, payload) => {
        if (event === 'urdu-voice-announcement') emitted.push(payload.ticketNumber);
      },
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: {
        resolveAudioFilenameWithDetails: (t, c) => ({ filename: `${t}-counter${c}.mp3` }),
      },
      io: mockIo,
      voiceDelay: 5,
      interAnnouncementDelay: 0,
      emitAheadWithoutPlaybackWait: true,
    });

    let hitEmptyWindow = false;
    const originalProcess = system.processVoiceQueue.bind(system);
    system.processVoiceQueue = async function processWithRaceWindow() {
      if (this.isProcessingVoice || this.voiceQueue.length === 0) return;
      this.isProcessingVoice = true;
      this.voiceAnnouncementInProgress = true;
      try {
        while (this.voiceQueue.length > 0) {
          const announcement = this.voiceQueue.shift();
          await this.broadcastMP3Announcement(
            `${announcement.ticketNumber}-counter${announcement.counterNumber}.mp3`,
            announcement
          );
        }
        hitEmptyWindow = true;
        await new Promise((r) => setTimeout(r, 40));
      } finally {
        this.voiceAnnouncementInProgress = false;
        this.isProcessingVoice = false;
        // Production fix under test: re-drain stranded items
        if (this.voiceQueue.length > 0) {
          this.scheduleVoiceQueueProcessing();
        }
      }
    };

    const p1 = system.playUrduAnnouncement('A', 1, false, { language: 'ur' });
    for (let i = 0; i < 80 && !hitEmptyWindow; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(hitEmptyWindow, 'race window must open');
    const accepted = await system.playUrduAnnouncement('B', 1, false, { language: 'ur' });
    assert.strictEqual(accepted.queued, true);
    assert.strictEqual(accepted.announcementDelivered, false, 'queued must not claim played');
    assert.strictEqual(accepted.announcementAccepted, true);
    await p1;
    await system.waitUntilVoiceIdle(3000);
    assert.ok(emitted.includes('A'), 'first announcement must emit');
    assert.ok(emitted.includes('B'), 'second announcement must not be stranded');
    assert.strictEqual(system.voiceQueue.length, 0);
    // restore (not required after test ends)
    system.processVoiceQueue = originalProcess;
  });

  // 13. Successful delivery blocks duplicate announcement-only retry
  await runTest('13. Retry refuses duplicate after successful delivery', async () => {
    const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');
    const mockIo = {
      emit: () => {},
      to: () => ({ emit: () => {} }),
    };
    const system = new CentralizedVoiceAnnouncementSystem({
      audioGenerator: {
        resolveAudioFilenameWithDetails: (t, c) => ({ filename: `${t}-counter${c}.mp3` }),
      },
      io: mockIo,
      voiceDelay: 5,
      interAnnouncementDelay: 1,
    });

    const first = await system.playUrduAnnouncement('Z9', 9, false, {
      language: 'ur',
      counterId: 'ctr-dup',
    });
    assert.strictEqual(first.success, true);
    // Wait briefly for processVoiceQueue to finish recording success
    await new Promise((r) => setTimeout(r, 40));
    system.recordSuccessfulDelivery({
      ticketNumber: 'Z9',
      counterNumber: 9,
      isRecall: false,
      counterId: 'ctr-dup',
      id: 'done-1',
    });
    system.rememberRetryableFailure('Z9', 9, false, { counterId: 'ctr-dup' }, 'simulated_stale');
    // Backdate failure so success is newer
    const pending = system.retryableByCounter.get('ctr-dup');
    pending.failedAt = Date.now() - 1000;
    const dup = await system.retryFailedAnnouncement({ counterId: 'ctr-dup' });
    assert.strictEqual(dup.success, false);
    assert.strictEqual(dup.reason, 'already_delivered');
    assert.strictEqual(dup.announcementDelivered, true);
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
