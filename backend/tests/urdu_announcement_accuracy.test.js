'use strict';

/**
 * Critical announcement accuracy tests.
 * Ensures E≠A, recall keeps exact ticket, and compose uses exact prefix/digits.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UrduAudioGenerator } = require('../services/urduAudioGenerator');
const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

const ROOT = path.join(__dirname, '..');
const AUDIO_UR = path.join(ROOT, 'audio', 'ur');
const SEGMENTS = path.join(AUDIO_UR, 'segments');
const TMP = path.join(__dirname, '_tmp_accuracy_audio');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function resetTmp() {
  fs.rmSync(TMP, { recursive: true, force: true });
  ensureDir(TMP);
  ensureDir(path.join(TMP, 'segments'));
}

function copySegments() {
  assert.ok(fs.existsSync(SEGMENTS), `segments missing at ${SEGMENTS}`);
  for (const name of fs.readdirSync(SEGMENTS)) {
    if (!name.endsWith('.mp3') && name !== 'SEGMENT_VOICE_MANIFEST.json') continue;
    fs.copyFileSync(path.join(SEGMENTS, name), path.join(TMP, 'segments', name));
  }
}

async function run() {
  console.log('🧪 Urdu announcement accuracy tests');

  assert.ok(fs.existsSync(path.join(SEGMENTS, 'letter_A.mp3')), 'letter_A.mp3 required');
  assert.ok(fs.existsSync(path.join(SEGMENTS, 'letter_E.mp3')), 'letter_E.mp3 required');
  assert.notStrictEqual(
    sha256(fs.readFileSync(path.join(SEGMENTS, 'letter_A.mp3'))),
    sha256(fs.readFileSync(path.join(SEGMENTS, 'letter_E.mp3'))),
    'letter_A and letter_E atoms must differ'
  );

  resetTmp();
  copySegments();

  // Plant a cloned complete-sentence trap: E001-counter1.mp3 bytes === A001-counter1.mp3
  const fakeA = Buffer.alloc(1600, 0x58);
  fakeA[0] = 0xff; fakeA[1] = 0xfb; fakeA[2] = 0x90; fakeA[3] = 0x00;
  Buffer.from('FAKE-A001-COMPLETE-SENTENCE-AUDIO').copy(fakeA, 4);
  const cloneSha = sha256(fakeA);
  fs.writeFileSync(path.join(TMP, 'A001-counter1.mp3'), fakeA);
  fs.writeFileSync(path.join(TMP, 'E001-counter1.mp3'), Buffer.from(fakeA));

  const trapManifest = {
    version: 'test',
    files: [
      {
        filename: 'A001-counter1.mp3',
        ticketNumber: 'A001',
        counterNumber: 1,
        isRecall: false,
        eligibleForPlayback: true,
        sha256: cloneSha,
        technicalProvenance: 'test_clone',
        humanVoiceApproval: 'approved',
      },
      {
        filename: 'E001-counter1.mp3',
        ticketNumber: 'E001',
        counterNumber: 1,
        isRecall: false,
        eligibleForPlayback: true,
        sha256: cloneSha,
        technicalProvenance: 'test_clone',
        humanVoiceApproval: 'approved',
      },
    ],
  };
  const trapManifestPath = path.join(TMP, 'trap-manifest.json');
  fs.writeFileSync(trapManifestPath, JSON.stringify(trapManifest, null, 2));

  const gen = new UrduAudioGenerator(TMP, ensureDir, trapManifestPath);

  // 1) Exact prefix composition
  const a = gen.resolveAudioFilenameWithDetails('A001', 1, false);
  const e = gen.resolveAudioFilenameWithDetails('E001', 1, false);
  assert.ok(a && a.filename, 'A001 must resolve');
  assert.ok(e && e.filename, 'E001 must resolve');
  assert.ok(a.segmentOrder && a.segmentOrder.includes('letter_A.mp3'), 'A001 must include letter_A');
  assert.ok(e.segmentOrder && e.segmentOrder.includes('letter_E.mp3'), 'E001 must include letter_E');
  assert.ok(!e.segmentOrder.includes('letter_A.mp3'), 'E001 must NEVER include letter_A');
  assert.notStrictEqual(a.filename, e.filename, 'A001 and E001 filenames must differ');
  assert.notStrictEqual(
    sha256(fs.readFileSync(path.join(TMP, a.filename))),
    sha256(fs.readFileSync(path.join(TMP, e.filename))),
    'A001 and E001 composed audio bytes must differ'
  );
  console.log('  ✅ A001 vs E001 prefix accuracy');

  // 2) Leading zeros preserved
  const z = gen.resolveAudioFilenameWithDetails('E001', 2, false);
  assert.ok(z.segmentOrder.includes('digit_0.mp3'));
  assert.ok(z.segmentOrder.includes('digit_1.mp3'));
  const zeroCount = z.segmentOrder.filter((s) => s === 'digit_0.mp3').length;
  assert.ok(zeroCount >= 2, 'E001 must keep leading zeros');
  console.log('  ✅ Leading zeros preserved');

  // 3) Recall keeps exact ticket (A001 after A002 composed)
  gen.resolveAudioFilenameWithDetails('A002', 1, false);
  const recall = gen.resolveAudioFilenameWithDetails('A001', 1, true);
  assert.ok(recall && recall.filename.includes('A001'), 'Recall must target A001');
  assert.ok(recall.segmentOrder.includes('phrase_once_again.mp3'), 'Recall must include once-again phrase');
  assert.ok(recall.segmentOrder.includes('letter_A.mp3'));
  assert.ok(!recall.segmentOrder.includes('letter_E.mp3'));
  assert.ok(String(recall.filename).includes('A001'), 'Recall filename must be A001');
  console.log('  ✅ Recall exact ticket accuracy');

  // 4) Cross-ticket SHA uniqueness helper
  assert.strictEqual(gen.isUniqueTicketAudio(cloneSha, 'A001'), false);
  assert.strictEqual(gen.isUniqueTicketAudio(cloneSha, 'E001'), false);
  console.log('  ✅ Cross-ticket SHA clone rejection');

  // 5) Voice system broadcast payload identity + pacing > 50ms default
  const emits = [];
  const fakeIo = { emit: (evt, payload) => emits.push({ evt, payload }) };
  const voice = new CentralizedVoiceAnnouncementSystem({
    audioGenerator: gen,
    io: fakeIo,
    voiceDelay: 30,
    interAnnouncementDelay: 1,
    completionWaitTimeoutMs: 40,
  });
  assert.ok(voice.voiceDelay >= 30);
  const ok = await voice.broadcastMP3Announcement(e.filename, {
    ticketNumber: 'E001',
    counterNumber: 1,
    isRecall: false,
    id: 'test-ann-e001',
    departmentId: 'dept-e',
    diagnostics: e.diagnostics,
  });
  assert.strictEqual(ok, true);
  const mp3 = emits.find((x) => x.evt === 'urdu-voice-announcement');
  assert.ok(mp3, 'must emit urdu-voice-announcement');
  assert.strictEqual(mp3.payload.ticketNumber, 'E001');
  assert.strictEqual(mp3.payload.ticketPrefix, 'E');
  assert.ok(String(mp3.payload.audioUrl).includes('E001'));
  assert.ok(!String(mp3.payload.audioUrl).includes('A001'));
  console.log('  ✅ Broadcast payload ticket identity');

  // Cleanup temp
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('✅ All announcement accuracy tests passed');
}

run().catch((err) => {
  console.error('❌ Accuracy tests failed:', err);
  process.exit(1);
});
