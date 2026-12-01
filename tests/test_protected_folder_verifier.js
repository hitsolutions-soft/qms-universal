/**
 * Isolated Unit Test Suite: Protected Folder Integrity Verifier
 * 
 * Tests all edge cases using disposable fixtures created in scratch/:
 * 1. Nested folders and subdirectories
 * 2. Duplicate filenames across different directories
 * 3. Added file detection
 * 4. Missing / deleted file detection
 * 5. Changed content (SHA-256 mismatch)
 * 6. Changed size (Size mismatch)
 * 7. Malformed CSV rows (unclosed quotes, invalid columns, non-hex hashes)
 * 8. Duplicate paths in baseline CSV
 * 9. Paths outside protected root boundary
 * 10. Unexpectedly empty baselines
 * 11. Symlink / junction explicit detection
 * 12. Empty directory inventory
 * 
 * Strictly uses disposable test fixtures that are cleaned up in finally block.
 * Never touches or mutates Direst Client .bat Upadates.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const {
  normalizeRelativePath,
  resolveBaselinePath,
  parseCsv,
  parseBaselineCsv,
  inventoryDirectory,
  compareInventories,
  verifyProtectedFolder
} = require('../scripts/verify_protected_folder_integrity');

const SCRATCH = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch');
const FIXTURE_ROOT = path.join(SCRATCH, `test_verifier_fixture_${Date.now()}`);

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex').toUpperCase();
}

console.log('🧪 Starting Protected Folder Integrity Verifier Test Suite...\n');

let passCount = 0;
let totalCount = 0;

function test(name, fn) {
  totalCount++;
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passCount++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    throw err;
  }
}

try {
  fs.mkdirSync(FIXTURE_ROOT, { recursive: true });

  // ---------------------------------------------------------------------------
  // Group 1: Path Normalization & Boundary Enforcement
  // ---------------------------------------------------------------------------
  console.log('--- Group 1: Path Normalization & Boundary Security ---');

  test('normalizeRelativePath standardizes separators and trims', () => {
    assert.strictEqual(normalizeRelativePath('folder\\sub\\file.txt'), 'folder/sub/file.txt');
    assert.strictEqual(normalizeRelativePath('/leading/slash.txt'), 'leading/slash.txt');
    assert.strictEqual(normalizeRelativePath('./current/dir.txt'), 'current/dir.txt');
  });

  test('normalizeRelativePath rejects path traversal (..)', () => {
    assert.throws(() => normalizeRelativePath('../escape.txt'), /Path traversal/);
    assert.throws(() => normalizeRelativePath('folder/../../escape.txt'), /Path traversal/);
  });

  test('resolveBaselinePath resolves inside protected root and extracts relative path', () => {
    const root = path.join(FIXTURE_ROOT, 'protected');
    fs.mkdirSync(root, { recursive: true });

    const absPath = path.join(root, 'sub', 'file.bat');
    assert.strictEqual(resolveBaselinePath(absPath, root), 'sub/file.bat');
    assert.strictEqual(resolveBaselinePath('sub/file.bat', root), 'sub/file.bat');
  });

  test('resolveBaselinePath rejects paths outside protected root', () => {
    const root = path.join(FIXTURE_ROOT, 'protected');
    const outside = path.join(FIXTURE_ROOT, 'other', 'file.txt');
    assert.throws(() => resolveBaselinePath(outside, root), /Security boundary violation/);
    assert.throws(() => resolveBaselinePath('C:\\Windows\\System32\\cmd.exe', root), /Security boundary violation/);
  });

  // ---------------------------------------------------------------------------
  // Group 2: CSV Parsing & Validation
  // ---------------------------------------------------------------------------
  console.log('\n--- Group 2: CSV Parsing & Error Rejection ---');

  test('parseCsv handles RFC-4180 quotes, escaped quotes, and commas', () => {
    const raw = '"Hash","Path"\n"ABC","file,with,comma.txt"\n"DEF","file""with""quotes.txt"';
    const rows = parseCsv(raw);
    assert.strictEqual(rows.length, 3);
    assert.strictEqual(rows[1][1], 'file,with,comma.txt');
    assert.strictEqual(rows[2][1], 'file"with"quotes.txt');
  });

  test('parseBaselineCsv rejects unclosed quotes', () => {
    const malformed = '"Hash","Path"\n"ABC,unclosed';
    assert.throws(() => parseBaselineCsv(malformed, FIXTURE_ROOT), /Unclosed quote/);
  });

  test('parseBaselineCsv rejects missing columns', () => {
    const badHeader = '"OnlyOneColumn"\n"Value"';
    assert.throws(() => parseBaselineCsv(badHeader, FIXTURE_ROOT), /Malformed CSV Header/);
  });

  test('parseBaselineCsv rejects invalid SHA-256 format', () => {
    const badHash = '"Hash","Path"\n"NOT_A_VALID_SHA256_HEX","test.txt"';
    assert.throws(() => parseBaselineCsv(badHash, FIXTURE_ROOT), /Invalid SHA-256 checksum format/);
  });

  test('parseBaselineCsv rejects duplicate relative paths', () => {
    const validHash = 'A'.repeat(64);
    const dupCsv = `"Hash","Path"\n"${validHash}","sub/file.txt"\n"${validHash}","sub\\file.txt"`;
    assert.throws(() => parseBaselineCsv(dupCsv, FIXTURE_ROOT), /Duplicate path in baseline CSV/);
  });

  test('parseBaselineCsv rejects unexpectedly empty baselines', () => {
    assert.throws(() => parseBaselineCsv('', FIXTURE_ROOT), /Baseline CSV is completely empty/);
    assert.throws(() => parseBaselineCsv('"Hash","Path"', FIXTURE_ROOT), /zero data records/);
  });

  // ---------------------------------------------------------------------------
  // Group 3: Nested Folders & Duplicate Filenames
  // ---------------------------------------------------------------------------
  console.log('\n--- Group 3: Nested Folders & Duplicate Filenames ---');

  test('Verifier handles deeply nested folders without flattening', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_nested');
    const subDir = path.join(caseDir, 'level1', 'level2');
    fs.mkdirSync(subDir, { recursive: true });

    const content = 'deep nested content';
    const filePath = path.join(subDir, 'nested.txt');
    fs.writeFileSync(filePath, content);

    const h = sha256(content);
    const csvContent = `"Hash","Path"\n"${h}","level1/level2/nested.txt"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, true);
    assert.strictEqual(report.matchedFiles.length, 1);
    assert.strictEqual(report.matchedFiles[0].path, 'level1/level2/nested.txt');
  });

  test('Verifier distinguishes duplicate filenames in different directories (no basename collision)', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_dup_names');
    const dirA = path.join(caseDir, 'dept_a');
    const dirB = path.join(caseDir, 'dept_b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const contentA = 'content for dept A';
    const contentB = 'content for dept B';
    fs.writeFileSync(path.join(dirA, 'config.json'), contentA);
    fs.writeFileSync(path.join(dirB, 'config.json'), contentB);

    const hashA = sha256(contentA);
    const hashB = sha256(contentB);

    const csvContent = `"Hash","Path"\n"${hashA}","dept_a/config.json"\n"${hashB}","dept_b/config.json"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, true);
    assert.strictEqual(report.matchedFiles.length, 2);
    assert.strictEqual(report.missingFiles.length, 0);
    assert.strictEqual(report.addedFiles.length, 0);
  });

  // ---------------------------------------------------------------------------
  // Group 4: Exact Set Comparison (Added, Missing, Modified)
  // ---------------------------------------------------------------------------
  console.log('\n--- Group 4: Exact Set Comparison (Added, Missing, Modified) ---');

  test('Verifier reports added untracked files', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_added');
    fs.mkdirSync(caseDir, { recursive: true });

    fs.writeFileSync(path.join(caseDir, 'expected.txt'), 'expected');
    fs.writeFileSync(path.join(caseDir, 'stray_untracked.txt'), 'stray');

    const csvContent = `"Hash","Path"\n"${sha256('expected')}","expected.txt"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, false);
    assert.strictEqual(report.addedFiles.length, 1);
    assert.strictEqual(report.addedFiles[0].path, 'stray_untracked.txt');
    assert.strictEqual(report.missingFiles.length, 0);
  });

  test('Verifier reports missing deleted files', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_missing');
    fs.mkdirSync(caseDir, { recursive: true });

    fs.writeFileSync(path.join(caseDir, 'present.txt'), 'present');

    const csvContent = `"Hash","Path"\n"${sha256('present')}","present.txt"\n"${sha256('missing')}","deleted.txt"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, false);
    assert.strictEqual(report.missingFiles.length, 1);
    assert.strictEqual(report.missingFiles[0].path, 'deleted.txt');
    assert.strictEqual(report.addedFiles.length, 0);
  });

  test('Verifier reports modified content (SHA-256 hash mismatch)', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_modified_hash');
    fs.mkdirSync(caseDir, { recursive: true });

    fs.writeFileSync(path.join(caseDir, 'file.txt'), 'tampered content');

    const originalHash = sha256('original content');
    const csvContent = `"Hash","Path"\n"${originalHash}","file.txt"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, false);
    assert.strictEqual(report.modifiedFiles.length, 1);
    assert.strictEqual(report.modifiedFiles[0].path, 'file.txt');
    assert.strictEqual(report.modifiedFiles[0].hashMismatch, true);
    assert.strictEqual(report.modifiedFiles[0].expectedHash, originalHash);
  });

  test('Verifier reports modified size (Size mismatch)', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_modified_size');
    fs.mkdirSync(caseDir, { recursive: true });

    const fileContent = 'exact content';
    fs.writeFileSync(path.join(caseDir, 'sized.txt'), fileContent);

    // CSV with size column specifying wrong size
    const csvContent = `"Hash","Path","Size"\n"${sha256(fileContent)}","sized.txt","999"`;

    const baseline = parseBaselineCsv(csvContent, caseDir);
    const inventory = inventoryDirectory(caseDir, caseDir);
    const report = compareInventories(baseline, inventory);

    assert.strictEqual(report.isMatch, false);
    assert.strictEqual(report.modifiedFiles.length, 1);
    assert.strictEqual(report.modifiedFiles[0].sizeMismatch, true);
    assert.strictEqual(report.modifiedFiles[0].expectedSize, 999);
    assert.strictEqual(report.modifiedFiles[0].actualSize, Buffer.byteLength(fileContent));
  });

  // ---------------------------------------------------------------------------
  // Group 5: Symlink & Empty Directory Detection
  // ---------------------------------------------------------------------------
  console.log('\n--- Group 5: Symlinks & Empty Directories ---');

  test('inventoryDirectory inventories empty directories', () => {
    const caseDir = path.join(FIXTURE_ROOT, 'case_empty_dir');
    const emptySub = path.join(caseDir, 'empty_child');
    fs.mkdirSync(emptySub, { recursive: true });

    const inventory = inventoryDirectory(caseDir, caseDir);
    assert.strictEqual(inventory.emptyDirectories.has('empty_child'), true);
  });

  test('compareInventories flags symlink anomalies explicitly', () => {
    const fakeInventory = {
      files: new Map(),
      directories: new Set(),
      emptyDirectories: new Set(),
      symlinks: new Map([
        ['suspicious_link', { target: 'C:\\Windows\\System32', message: 'Symlink detected' }]
      ])
    };

    const baseline = new Map();
    const report = compareInventories(baseline, fakeInventory);

    assert.strictEqual(report.isMatch, false);
    assert.strictEqual(report.symlinkAnomalies.length, 1);
    assert.strictEqual(report.symlinkAnomalies[0].path, 'suspicious_link');
  });

  console.log('\n======================================================');
  console.log(`🎉 All ${passCount} / ${totalCount} verifier test cases passed successfully!`);
  console.log('======================================================\n');
} finally {
  // Clean up disposable fixture root
  try {
    fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  } catch (_) {}
}
