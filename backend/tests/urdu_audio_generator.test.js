const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { UrduAudioGenerator, SimpleHttpClient } = require('../services/urduAudioGenerator');

console.log('🧪 Starting Urdu Audio Generator Unit Test Suite...\n');

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    testsFailed++;
  }
}

// 1. Module Exports & Instantiation
runTest('UrduAudioGenerator and SimpleHttpClient are properly exported', () => {
  assert.strictEqual(typeof UrduAudioGenerator, 'function');
  assert.strictEqual(typeof SimpleHttpClient, 'function');
  
  const client = new SimpleHttpClient();
  assert.strictEqual(typeof client.get, 'function');
  assert.strictEqual(typeof client.getStream, 'function');
});

runTest('UrduAudioGenerator instantiates with custom audio directory and custom ensureDir function', () => {
  let dirPassed = null;
  const customDir = path.join(__dirname, 'mock_audio_dir');
  const generator = new UrduAudioGenerator(customDir, (dir) => {
    dirPassed = dir;
  });

  assert.strictEqual(generator.audioDir, customDir);
  assert.strictEqual(dirPassed, customDir);
});

// 2. Filename and URL Generation
runTest('getAudioFilename generates standardized kebab-case MP3 filenames', () => {
  const generator = new UrduAudioGenerator(path.join(__dirname, 'mock_audio'));
  assert.strictEqual(generator.getAudioFilename('A001', 1), 'A001-counter1.mp3');
  assert.strictEqual(generator.getAudioFilename('P085', 71), 'P085-counter71.mp3');
});

runTest('getAudioUrl generates correct relative web URL path for frontend playback', () => {
  const generator = new UrduAudioGenerator(path.join(__dirname, 'mock_audio'));
  assert.strictEqual(generator.getAudioUrl('A001', 1), '/audio/ur/A001-counter1.mp3');
  assert.strictEqual(generator.getAudioUrl('P085', 71), '/audio/ur/P085-counter71.mp3');
});

// 3. Audio File Existence & Validation
runTest('checkAudioExists returns false for non-existent audio file', () => {
  const generator = new UrduAudioGenerator(path.join(__dirname, 'mock_audio'));
  const exists = generator.checkAudioExists('Z999', 999);
  assert.strictEqual(exists, false);
});

// 4. Directory Listing and Stats
runTest('listAudioFiles returns an array and handles missing directory safely', () => {
  const nonExistentDir = path.join(__dirname, 'does_not_exist_' + Date.now());
  const generator = new UrduAudioGenerator(nonExistentDir, () => {});
  const files = generator.listAudioFiles();
  assert.strictEqual(Array.isArray(files), true);
  assert.strictEqual(files.length, 0);
});

runTest('getAudioStats aggregates count, size, and sizeMB cleanly', () => {
  const nonExistentDir = path.join(__dirname, 'does_not_exist_' + Date.now());
  const generator = new UrduAudioGenerator(nonExistentDir, () => {});
  const stats = generator.getAudioStats();
  
  assert.strictEqual(stats.totalFiles, 0);
  assert.strictEqual(stats.validFiles, 0);
  assert.strictEqual(stats.totalSize, 0);
  assert.strictEqual(stats.totalSizeMB, '0.00');
  assert.strictEqual(Array.isArray(stats.files), true);
});

// 5. Urdu Message Text Generation
runTest('getUrduAnnouncementMessage creates polite standard Urdu announcement message', () => {
  const generator = new UrduAudioGenerator(path.join(__dirname, 'mock_audio'));
  const message = generator.getUrduAnnouncementMessage('A001', 1, false);
  
  assert.strictEqual(typeof message, 'string');
  assert.strictEqual(message.includes('ٹکٹ نمبر'), true);
  assert.strictEqual(message.includes('کاؤنٹر نمبر'), true);
  assert.strictEqual(message.includes('تشریف لائیں'), true);
  // Ensure recall wording remains polite without urgency escalation
  assert.strictEqual(message.includes('فوری طور پر'), false);
});

runTest('getUrduAnnouncementMessage preserves polite recall wording without urgency escalation', () => {
  const generator = new UrduAudioGenerator(path.join(__dirname, 'mock_audio'));
  const message = generator.getUrduAnnouncementMessage('A001', 1, true);
  
  assert.strictEqual(typeof message, 'string');
  assert.strictEqual(message.includes('ٹکٹ نمبر'), true);
  assert.strictEqual(message.includes('کاؤنٹر نمبر'), true);
  assert.strictEqual(message.includes('تشریف لائیں'), true);
  assert.strictEqual(message.includes('فوری طور پر'), false);
});

// 6. Approved Female Segment Concatenation Composition
runTest('composeFromLocalSegments succeeds using approved female segments for operational coverage', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const result = generator.composeFromLocalSegments('C099', 8, false);
  
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.filename, 'C099-counter8.mp3');
  assert.strictEqual(result.technicalProvenance, 'composed_female_segments');
  // Composed from segment atoms — awaiting hall listening sign-off (accuracy-first policy)
  assert.strictEqual(result.humanVoiceApproval, 'pending_listening_approval');
  assert.ok(Array.isArray(result.segmentOrder));
  assert.ok(result.segmentOrder.includes('letter_C.mp3'));
});

// 7. Exact Audio Resolution & Dynamic Operational Coverage
runTest('resolveAudioFilename resolves approved reference female recording (C001, 1)', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const filename = generator.resolveAudioFilename('C001', 1, false);
  assert.strictEqual(filename, 'C001-counter1.mp3');
});

runTest('resolveAudioFilename resolves legacy candidates and dynamic female segment combinations', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  // O002-counter1.mp3 is now approved legacy candidate for OPD
  assert.strictEqual(generator.resolveAudioFilename('O002', 1, false), 'O002-counter1.mp3');
  // C002-counter1.mp3 is approved candidate
  assert.strictEqual(generator.resolveAudioFilename('C002', 1, false), 'C002-counter1.mp3');
  // O004-counter1.mp3 is dynamically composed from female segments
  assert.strictEqual(generator.resolveAudioFilename('O004', 1, false), 'O004-counter1.mp3');
});

runTest('resolveAudioFilename prefers exact composed recall when segments exist (C001 recall)', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const details = generator.resolveAudioFilenameWithDetails('C001', 1, true);
  assert(details, 'Details should be returned for C001 recall');
  // Accuracy-first: compose exact C001 recall from segments (includes once-again) when available
  assert.strictEqual(details.filename, 'C001-counter1-recall.mp3');
  assert.strictEqual(details.isRecall, true);
  assert.ok(details.segmentOrder && details.segmentOrder.includes('letter_C.mp3'));
  assert.ok(details.segmentOrder.includes('phrase_once_again.mp3'));
});

runTest('resolveAudioFilename supports recall with polite phrasing for arbitrary tickets (O004 recall)', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const details = generator.resolveAudioFilenameWithDetails('O004', 1, true);
  assert(details, 'Details should be returned for O004 recall');
  assert.strictEqual(details.filename, 'O004-counter1-recall.mp3');
  assert.strictEqual(details.isRecall, true);
});

runTest('resolveAudioFilename dynamically covers numbers beyond 999 (R1129, Counter 3)', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const filename = generator.resolveAudioFilename('R1129', 3, false);
  assert.strictEqual(filename, 'R1129-counter3.mp3');
});

runTest('generateAnnouncementAudio returns approved file for C001/1, A001/1, and O002/1', async () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const approvedFileC1 = await generator.generateAnnouncementAudio('C001', 1, false);
  assert.strictEqual(approvedFileC1, 'C001-counter1.mp3');
  const approvedFileA1 = await generator.generateAnnouncementAudio('A001', 1, false);
  assert.strictEqual(approvedFileA1, 'A001-counter1.mp3');
  const approvedFileO2 = await generator.generateAnnouncementAudio('O002', 1, false);
  assert.strictEqual(approvedFileO2, 'O002-counter1.mp3');
});

runTest('getEligiblePairs returns all operational pairs in manifest', () => {
  const realAudioDir = path.join(__dirname, '..', 'audio', 'ur');
  const generator = new UrduAudioGenerator(realAudioDir);
  const pairs = generator.getEligiblePairs();
  assert(pairs.length >= 100, `Expected at least 100 operational pairs, found ${pairs.length}`);
  const a001 = pairs.find(p => p.ticketNumber === 'A001' && p.counterNumber === 1);
  assert(a001, 'A001 Counter 1 must be eligible');
  assert.strictEqual(a001.humanVoiceApproval, 'approved');
});

console.log('\n====================================================');
console.log(`TEST SUMMARY: ${testsPassed} passed, ${testsFailed} failed`);
console.log('====================================================\n');

if (testsFailed > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
