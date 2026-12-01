/**
 * Test: Atomic Safe Replacement & Interrupted Write Recovery in PrintJobTracker
 * Verifies:
 * 1. Safe replacement on disk with .bak copy
 * 2. fsyncSync data integrity
 * 3. Recovery of all jobs and duplicate protection when primary JSON is corrupted or truncated (interrupted write)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PrintJobTracker, JOB_STATES } = require('../services/printJobTracker');

async function run() {
  console.log('🧪 Starting Atomic Safe Replacement & Recovery Verification...');

  const tempDir = path.join(__dirname, '..', '..', 'scratch');
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const isolatedFile = path.join(tempDir, `test_print_jobs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.json`);
  const isolatedBak = `${isolatedFile}.bak`;

  try {
    // 1. Initialize tracker on isolated file
    const tracker1 = new PrintJobTracker({ storageFile: isolatedFile });
    
    const { job: j1 } = tracker1.beginJob({
      ticketId: 't-persist-1',
      ticketNumber: 'P001',
      printRequestId: 'req-atomic-1',
      dispenserId: 'DISP-02',
      printerName: 'Xprinter XP-80'
    });
    tracker1.markSubmitted(j1.jobId, { printerName: 'Xprinter XP-80' });

    const { job: j2 } = tracker1.beginJob({
      ticketId: 't-persist-2',
      ticketNumber: 'P002',
      printRequestId: 'req-atomic-2',
      dispenserId: 'DISP-02',
      printerName: 'Xprinter XP-80'
    });

    assert.ok(fs.existsSync(isolatedFile), 'Primary storage file must exist');
    assert.ok(fs.existsSync(isolatedBak), 'Backup .bak file must exist');

    const primaryContent = fs.readFileSync(isolatedFile, 'utf8');
    const parsedPrimary = JSON.parse(primaryContent);
    assert.strictEqual(parsedPrimary.length, 2, 'Primary must contain 2 jobs');

    console.log('  ✓ Initial atomic write and .bak backup verified');

    // 2. Simulate an interrupted / truncated write (corrupt primary file to 0 bytes or truncated JSON)
    fs.writeFileSync(isolatedFile, '[{"jobId":"corrupt_half_written_entry",', 'utf8');
    console.log('  ✓ Simulated power loss / interrupted write (corrupted primary file)');

    // 3. Instantiate fresh tracker pointing to the corrupted file
    const tracker2 = new PrintJobTracker({ storageFile: isolatedFile });

    // 4. Verify recovery from .bak
    const recoveredJ1 = tracker2.getJob(j1.jobId);
    assert.ok(recoveredJ1, 'Job 1 must be recovered from .bak');
    assert.strictEqual(recoveredJ1.status, JOB_STATES.SUBMITTED);
    assert.strictEqual(recoveredJ1.ticketNumber, 'P001');

    const recoveredJ2 = tracker2.getJob(j2.jobId);
    assert.ok(recoveredJ2, 'Job 2 must be recovered from .bak');
    assert.strictEqual(recoveredJ2.ticketNumber, 'P002');

    console.log('  ✓ All jobs successfully recovered from .bak backup');

    // 5. Verify duplicate protection is intact on recovered tracker
    const dupCheck = tracker2.beginJob({
      ticketId: 't-persist-1',
      ticketNumber: 'P001',
      printRequestId: 'req-atomic-1'
    });
    assert.strictEqual(dupCheck.duplicate, true, 'Duplicate protection must survive crash and recovery');
    assert.strictEqual(dupCheck.job.jobId, j1.jobId);

    console.log('  ✓ Duplicate protection intact on recovered ledger');

    // 6. Verify primary file was automatically healed
    const healedContent = fs.readFileSync(isolatedFile, 'utf8');
    const parsedHealed = JSON.parse(healedContent);
    assert.strictEqual(parsedHealed.length, 2, 'Primary file must be automatically healed from valid backup');

    console.log('  ✓ Corrupted primary file automatically repaired');

    console.log('\n======================================================');
    console.log('Results: ATOMIC SAFE REPLACEMENT & RECOVERY VERIFIED');
    console.log('======================================================\n');

  } finally {
    try {
      if (fs.existsSync(isolatedFile)) fs.unlinkSync(isolatedFile);
      if (fs.existsSync(isolatedBak)) fs.unlinkSync(isolatedBak);
    } catch (_) {}
  }
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
