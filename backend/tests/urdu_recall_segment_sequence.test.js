'use strict';

/**
 * Recall must be prefix + full Call sequence (sequential segments).
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { UrduAudioGenerator } = require('../services/urduAudioGenerator');
const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

const AUDIO_UR = path.join(__dirname, '..', 'audio', 'ur');
const SEGMENTS = path.join(AUDIO_UR, 'segments');

function run() {
  assert.ok(fs.existsSync(path.join(SEGMENTS, 'phrase_once_again.mp3')));
  const onceAgainSize = fs.statSync(path.join(SEGMENTS, 'phrase_once_again.mp3')).size;
  assert.ok(
    onceAgainSize > 20000,
    `phrase_once_again.mp3 still looks like the stale tiny clip (${onceAgainSize} bytes)`
  );

  const gen = new UrduAudioGenerator(AUDIO_UR);

  const call = gen.buildAnnouncementSegmentPlan('A001', 2, false);
  const recall = gen.buildAnnouncementSegmentPlan('A001', 2, true);
  assert.strictEqual(call.success, true);
  assert.strictEqual(recall.success, true);
  assert.strictEqual(recall.contentSegments[0], 'phrase_once_again.mp3');
  assert.deepStrictEqual(recall.contentSegments.slice(1), call.contentSegments);
  assert.ok(recall.audioSegments.length === call.audioSegments.length + 1);

  const e025 = gen.buildAnnouncementSegmentPlan('E025', 5, true);
  assert.ok(e025.contentSegments.includes('letter_E.mp3'));
  assert.ok(e025.contentSegments.includes('digit_0.mp3'));
  assert.ok(e025.contentSegments.includes('digit_2.mp3'));
  assert.ok(e025.contentSegments.includes('digit_5.mp3'));

  const a1001 = gen.buildAnnouncementSegmentPlan('A1001', 10, true);
  assert.deepStrictEqual(
    a1001.contentSegments.filter((s) => /^digit_/.test(s) && s !== 'digit_10.mp3').slice(0, 4),
    ['digit_1.mp3', 'digit_0.mp3', 'digit_0.mp3', 'digit_1.mp3']
  );
  assert.ok(
    a1001.contentSegments.includes('digit_10.mp3'),
    'Counter 10 must use digit_10.mp3 (دس) when available'
  );

  const emits = [];
  const voice = new CentralizedVoiceAnnouncementSystem({
    audioGenerator: gen,
    io: { emit: (evt, payload) => emits.push({ evt, payload }) },
    emitAheadWithoutPlaybackWait: true,
    interAnnouncementDelay: 1,
  });

  return voice
    .playUrduAnnouncement('A001', 2, true, {
      announcementId: 'test-recall-a001-c2',
      counterId: 'c2',
      language: 'ur',
    })
    .then(async (queued) => {
      assert.ok(queued.success);
      await voice.waitUntilVoiceIdle(5000);
      const mp3 = emits.find((e) => e.evt === 'urdu-voice-announcement');
      assert.ok(mp3, 'must emit urdu-voice-announcement');
      assert.strictEqual(mp3.payload.ticketNumber, 'A001');
      assert.strictEqual(mp3.payload.isRecall, true);
      assert.strictEqual(mp3.payload.playbackMode, 'sequential_segments');
      assert.ok(Array.isArray(mp3.payload.audioSegments));
      assert.ok(mp3.payload.audioSegments.length >= 9);
      assert.strictEqual(mp3.payload.audioSegments[0].file, 'phrase_once_again.mp3');
      assert.strictEqual(mp3.payload.audioSegments[1].file, 'phrase_ticket_number.mp3');
      assert.ok(String(mp3.payload.announcementId).length > 0);
      console.log('✅ Recall segment sequence tests passed');
      console.log(
        `   phrase_once_again.mp3 = ${onceAgainSize} bytes; recall clips = ${mp3.payload.audioSegments.length}`
      );
    });
}

run().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
