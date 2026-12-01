/**
 * HitzQMS — Protected Folder Integrity Verifier
 * 
 * Verifies byte-for-byte preservation of the protected folder:
 * 'Direst Client .bat Upadates'
 * 
 * Architecture & Constraints:
 * 1. Recursive inventory of all files & directories, keyed strictly by normalized relative paths (never basenames).
 * 2. Exact set comparison reporting added, missing, and modified files separately.
 * 3. SHA-256 checksum and size validation.
 * 4. Robust RFC-4180 CSV parsing rejecting malformed rows, duplicate paths, paths escaping root, and empty baselines.
 * 5. Explicit symlink/junction detection via fs.lstatSync without following outside root.
 * 6. Empty directory inventory.
 * 7. Non-zero exit code on any mismatch, corruption, or anomaly.
 * 8. Never regenerates or alters the baseline.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Normalizes a relative path:
 * - Converts Windows backslashes (\) to POSIX forward slashes (/)
 * - Trims whitespace
 * - Strips leading/trailing slashes and redundant ./
 * - Rejects path traversal ('..')
 */
function normalizeRelativePath(relPath) {
  if (typeof relPath !== 'string') {
    throw new Error(`Invalid path: expected string, got ${typeof relPath}`);
  }
  let p = relPath.replace(/\\/g, '/').trim();

  // Remove leading './' or '/'
  p = p.replace(/^(\.\/|\/)+/, '');

  // Split into segments and reject any directory traversal attempts
  const segments = p.split('/').filter(Boolean);
  if (segments.some(seg => seg === '..')) {
    throw new Error(`Security violation: Path traversal ('..') detected in path: '${relPath}'`);
  }

  const normalized = segments.join('/');
  if (!normalized) {
    throw new Error(`Invalid empty relative path resolved from: '${relPath}'`);
  }
  return normalized;
}

/**
 * Resolves and validates a raw baseline path against the protected root directory.
 * Ensures the resolved target is strictly contained inside protectedRootDir.
 */
function resolveBaselinePath(rawPath, protectedRootDir) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('Missing or invalid path in baseline row');
  }

  const trimmed = rawPath.trim();
  const normalizedRoot = path.resolve(protectedRootDir);
  let resolvedFullPath;

  if (path.isAbsolute(trimmed)) {
    resolvedFullPath = path.resolve(trimmed);
  } else {
    resolvedFullPath = path.resolve(normalizedRoot, trimmed);
  }

  // Enforce boundary: resolved path MUST be strictly inside normalizedRoot
  const rel = path.relative(normalizedRoot, resolvedFullPath);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '') {
    throw new Error(`Security boundary violation: Baseline path '${rawPath}' resolves outside protected root '${protectedRootDir}' (resolved: '${resolvedFullPath}')`);
  }

  return normalizeRelativePath(rel);
}

/**
 * Parses an RFC-4180 CSV string into rows.
 * Handles quoted fields, escaped quotes (""), and varied newlines.
 */
function parseCsv(content) {
  if (typeof content !== 'string') {
    throw new Error('CSV content must be a string');
  }

  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;
  let i = 0;

  while (i < content.length) {
    const char = content[i];

    if (char === '"') {
      if (inQuotes && content[i + 1] === '"') {
        currentField += '"';
        i += 2;
        continue;
      }
      inQuotes = !inQuotes;
      i++;
      continue;
    }

    if (char === ',' && !inQuotes) {
      currentRow.push(currentField);
      currentField = '';
      i++;
      continue;
    }

    if ((char === '\r' || char === '\n') && !inQuotes) {
      if (char === '\r' && content[i + 1] === '\n') {
        i++;
      }
      currentRow.push(currentField);
      currentField = '';
      if (currentRow.length > 1 || (currentRow.length === 1 && currentRow[0].trim() !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      i++;
      continue;
    }

    currentField += char;
    i++;
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: Unclosed quote detected in baseline file');
  }

  if (currentField !== '' || currentRow.length > 0) {
    currentRow.push(currentField);
    if (currentRow.length > 1 || (currentRow.length === 1 && currentRow[0].trim() !== '')) {
      rows.push(currentRow);
    }
  }

  return rows;
}

/**
 * Parses baseline CSV content and validates each record.
 * Rejects empty baselines, malformed rows, duplicate paths, invalid hashes, and out-of-boundary paths.
 */
function parseBaselineCsv(csvContent, protectedRootDir) {
  const rows = parseCsv(csvContent);

  if (rows.length === 0) {
    throw new Error('Baseline CSV is completely empty');
  }

  const rawHeader = rows[0].map(h => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const hashIdx = rawHeader.findIndex(h => h === 'hash' || h === 'sha256' || h === 'checksum');
  const pathIdx = rawHeader.findIndex(h => h === 'path' || h === 'filepath' || h === 'file');
  const sizeIdx = rawHeader.findIndex(h => h === 'size' || h === 'bytes' || h === 'length');

  if (hashIdx === -1 || pathIdx === -1) {
    throw new Error(`Malformed CSV Header: Must contain at least 'Hash' and 'Path' columns. Found: ${JSON.stringify(rows[0])}`);
  }

  const dataRows = rows.slice(1);
  if (dataRows.length === 0) {
    throw new Error('Baseline CSV contains a header but zero data records');
  }

  const baselineMap = new Map();

  for (let r = 0; r < dataRows.length; r++) {
    const row = dataRows[r];
    const rowNum = r + 2; // 1-indexed, accounting for header

    if (row.length <= Math.max(hashIdx, pathIdx)) {
      throw new Error(`Malformed CSV Row ${rowNum}: Insufficient columns (expected at least ${Math.max(hashIdx, pathIdx) + 1}, got ${row.length}): ${JSON.stringify(row)}`);
    }

    const rawHash = row[hashIdx].trim().replace(/^"|"$/g, '');
    const rawPath = row[pathIdx].trim().replace(/^"|"$/g, '');

    // Validate SHA-256 hash format (64 hex characters)
    if (!/^[A-Fa-f0-9]{64}$/.test(rawHash)) {
      throw new Error(`Malformed CSV Row ${rowNum}: Invalid SHA-256 checksum format ('${rawHash}') for path '${rawPath}'`);
    }

    // Resolve and enforce boundary
    const normalizedRelPath = resolveBaselinePath(rawPath, protectedRootDir);

    // Reject duplicate paths in baseline
    if (baselineMap.has(normalizedRelPath)) {
      throw new Error(`Duplicate path in baseline CSV at Row ${rowNum}: '${normalizedRelPath}' was already defined`);
    }

    let expectedSize = null;
    if (sizeIdx !== -1 && row.length > sizeIdx && row[sizeIdx].trim() !== '') {
      const parsedSize = parseInt(row[sizeIdx].trim().replace(/^"|"$/g, ''), 10);
      if (isNaN(parsedSize) || parsedSize < 0) {
        throw new Error(`Malformed CSV Row ${rowNum}: Invalid size value ('${row[sizeIdx]}')`);
      }
      expectedSize = parsedSize;
    }

    baselineMap.set(normalizedRelPath, {
      hash: rawHash.toUpperCase(),
      size: expectedSize,
      rawPath: rawPath
    });
  }

  return baselineMap;
}

/**
 * Computes SHA-256 hash of a file buffer or stream.
 */
function computeFileHash(filePath) {
  const hash = crypto.createHash('sha256');
  const buffer = fs.readFileSync(filePath);
  hash.update(buffer);
  return hash.digest('hex').toUpperCase();
}

/**
 * Recursively inventories a directory.
 * Uses fs.lstatSync to explicitly identify symlinks/junctions without following them outside.
 * Keys files and directories by normalized relative path.
 */
function inventoryDirectory(dirPath, rootDir = dirPath) {
  const normalizedRoot = path.resolve(rootDir);
  const files = new Map();
  const directories = new Set();
  const emptyDirectories = new Set();
  const symlinks = new Map();

  function scan(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir);
    } catch (err) {
      throw new Error(`Failed to read directory '${currentDir}': ${err.message}`);
    }

    const relDir = path.relative(normalizedRoot, currentDir);
    if (relDir !== '') {
      const normRelDir = normalizeRelativePath(relDir);
      directories.add(normRelDir);
      if (entries.length === 0) {
        emptyDirectories.add(normRelDir);
      }
    }

    for (const name of entries) {
      const fullPath = path.join(currentDir, name);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch (err) {
        throw new Error(`Failed to lstat '${fullPath}': ${err.message}`);
      }

      const relPath = normalizeRelativePath(path.relative(normalizedRoot, fullPath));

      if (stat.isSymbolicLink()) {
        let target = '';
        try {
          target = fs.readlinkSync(fullPath);
        } catch (_) {}
        symlinks.set(relPath, {
          target,
          fullPath,
          message: `Symlink/junction detected: '${relPath}' -> '${target}'`
        });
        // Symlinks are recorded explicitly and never traversed as subdirectories
        continue;
      }

      if (stat.isDirectory()) {
        scan(fullPath);
      } else if (stat.isFile()) {
        const hash = computeFileHash(fullPath);
        files.set(relPath, {
          size: stat.size,
          hash: hash,
          fullPath: fullPath,
          mtimeMs: stat.mtimeMs
        });
      }
    }
  }

  scan(path.resolve(dirPath));
  return { files, directories, emptyDirectories, symlinks };
}

/**
 * Compares exact baseline and current inventory sets.
 * Reports added, missing, and modified files separately with full details.
 */
function compareInventories(baselineMap, currentInventory) {
  const missingFiles = [];
  const addedFiles = [];
  const modifiedFiles = [];
  const matchedFiles = [];
  const symlinkAnomalies = [];

  // 1. Check symlink anomalies
  for (const [relPath, symInfo] of currentInventory.symlinks.entries()) {
    symlinkAnomalies.push({
      path: relPath,
      target: symInfo.target,
      message: symInfo.message
    });
  }

  // 2. Identify missing files (in baseline, not in current)
  for (const [relPath, expected] of baselineMap.entries()) {
    if (!currentInventory.files.has(relPath)) {
      missingFiles.push({
        path: relPath,
        expectedHash: expected.hash,
        expectedSize: expected.size,
        rawPath: expected.rawPath
      });
    }
  }

  // 3. Identify added files (in current, not in baseline)
  for (const [relPath, current] of currentInventory.files.entries()) {
    if (!baselineMap.has(relPath)) {
      addedFiles.push({
        path: relPath,
        actualHash: current.hash,
        actualSize: current.size,
        fullPath: current.fullPath
      });
    }
  }

  // 4. Compare files present in both (check hash and size)
  for (const [relPath, expected] of baselineMap.entries()) {
    if (currentInventory.files.has(relPath)) {
      const current = currentInventory.files.get(relPath);
      const hashMatch = current.hash.toUpperCase() === expected.hash.toUpperCase();
      const sizeMatch = (expected.size !== null && expected.size !== undefined)
        ? current.size === expected.size
        : true;

      if (!hashMatch || !sizeMatch) {
        modifiedFiles.push({
          path: relPath,
          hashMismatch: !hashMatch,
          sizeMismatch: !sizeMatch,
          expectedHash: expected.hash,
          actualHash: current.hash,
          expectedSize: expected.size,
          actualSize: current.size
        });
      } else {
        matchedFiles.push({
          path: relPath,
          hash: current.hash,
          size: current.size
        });
      }
    }
  }

  const isMatch = (
    missingFiles.length === 0 &&
    addedFiles.length === 0 &&
    modifiedFiles.length === 0 &&
    symlinkAnomalies.length === 0
  );

  return {
    isMatch,
    missingFiles,
    addedFiles,
    modifiedFiles,
    matchedFiles,
    symlinkAnomalies,
    emptyDirectories: Array.from(currentInventory.emptyDirectories),
    totalBaseline: baselineMap.size,
    totalCurrent: currentInventory.files.size
  };
}

/**
 * Main verification execution runner.
 */
function verifyProtectedFolder(options = {}) {
  const root = options.rootDir || path.resolve(__dirname, '..');
  const protectedDir = options.protectedDir || path.join(root, 'Direst Client .bat Upadates');
  const baselineCsvPath = options.baselineCsv || path.join(root, 'scratch_direct_client_updates_hashes_baseline.csv');
  const verbose = options.verbose !== false;

  if (verbose) {
    console.log('===============================================================');
    console.log('       HitzQMS Protected Folder Integrity Verifier            ');
    console.log('===============================================================');
    console.log(`Protected Directory: ${protectedDir}`);
    console.log(`Baseline CSV Source: ${baselineCsvPath}\n`);
  }

  // 1. Verify existence of protected folder
  if (!fs.existsSync(protectedDir)) {
    const err = new Error(`CRITICAL: Protected directory does not exist: '${protectedDir}'`);
    if (verbose) console.error(err.message);
    return { success: false, error: err };
  }

  // 2. Read and parse baseline CSV
  if (!fs.existsSync(baselineCsvPath)) {
    const err = new Error(`CRITICAL: Baseline CSV not found at '${baselineCsvPath}'`);
    if (verbose) console.error(err.message);
    return { success: false, error: err };
  }

  let baselineMap;
  try {
    const csvContent = fs.readFileSync(baselineCsvPath, 'utf8');
    baselineMap = parseBaselineCsv(csvContent, protectedDir);
    if (verbose) {
      console.log(`[CSV] Successfully parsed and validated ${baselineMap.size} baseline records.`);
    }
  } catch (err) {
    if (verbose) console.error(`[CSV ERROR] ${err.message}`);
    return { success: false, error: err };
  }

  // 3. Inventory current protected folder
  let currentInventory;
  try {
    currentInventory = inventoryDirectory(protectedDir, protectedDir);
    if (verbose) {
      console.log(`[INVENTORY] Scanned ${currentInventory.files.size} files, ${currentInventory.directories.size} directories, ${currentInventory.emptyDirectories.size} empty directories, ${currentInventory.symlinks.size} symlinks.`);
    }
  } catch (err) {
    if (verbose) console.error(`[INVENTORY ERROR] ${err.message}`);
    return { success: false, error: err };
  }

  // 4. Compare inventories
  const report = compareInventories(baselineMap, currentInventory);

  if (verbose) {
    console.log('\n----------------- VERIFICATION AUDIT RESULTS -----------------');
    console.log(`Total Baseline Expected Files: ${report.totalBaseline}`);
    console.log(`Total Current Files on Disk:   ${report.totalCurrent}`);
    console.log(`Matched Files:                 ${report.matchedFiles.length}`);
    console.log(`Added Files:                   ${report.addedFiles.length}`);
    console.log(`Missing Files:                 ${report.missingFiles.length}`);
    console.log(`Modified Files:                ${report.modifiedFiles.length}`);
    console.log(`Symlink / Junction Anomalies:  ${report.symlinkAnomalies.length}`);
    console.log(`Empty Directories:             ${report.emptyDirectories.length}`);
    console.log('--------------------------------------------------------------');

    if (report.matchedFiles.length > 0) {
      console.log('\n✅ Matched Files (Exact Relative Path & SHA-256):');
      for (const m of report.matchedFiles) {
        console.log(`   [MATCH] ${m.path.padEnd(52)} (${m.size} bytes)`);
      }
    }

    if (report.addedFiles.length > 0) {
      console.error('\n❌ ADDED FILES DETECTED (Present on disk but absent from baseline):');
      for (const a of report.addedFiles) {
        console.error(`   + [ADDED] ${a.path} (${a.actualSize} bytes, SHA-256: ${a.actualHash})`);
      }
    }

    if (report.missingFiles.length > 0) {
      console.error('\n❌ MISSING FILES DETECTED (Expected in baseline but missing from disk):');
      for (const m of report.missingFiles) {
        console.error(`   - [MISSING] ${m.path} (Expected SHA-256: ${m.expectedHash})`);
      }
    }

    if (report.modifiedFiles.length > 0) {
      console.error('\n❌ MODIFIED FILES DETECTED (Content or size mismatch):');
      for (const m of report.modifiedFiles) {
        console.error(`   ! [MODIFIED] ${m.path}`);
        if (m.hashMismatch) {
          console.error(`       Hash expected: ${m.expectedHash}`);
          console.error(`       Hash actual:   ${m.actualHash}`);
        }
        if (m.sizeMismatch) {
          console.error(`       Size expected: ${m.expectedSize} bytes`);
          console.error(`       Size actual:   ${m.actualSize} bytes`);
        }
      }
    }

    if (report.symlinkAnomalies.length > 0) {
      console.error('\n⚠️ SYMLINK / JUNCTION ANOMALIES DETECTED:');
      for (const s of report.symlinkAnomalies) {
        console.error(`   ! [SYMLINK] ${s.message}`);
      }
    }

    if (report.emptyDirectories.length > 0) {
      console.log('\n📁 Preserved Empty Directories:');
      for (const d of report.emptyDirectories) {
        console.log(`   [DIR] ${d}`);
      }
    }

    console.log('\n===============================================================');
    if (report.isMatch) {
      console.log('🎉 100% BYTE-FOR-BYTE IDENTICAL INTEGRITY VERIFIED!');
      console.log('All protected baseline files matched exact relative paths and SHA-256 checksums.');
      console.log('Zero additions, zero deletions, zero modifications, zero symlinks.');
      console.log('===============================================================');
    } else {
      console.error('🛑 INTEGRITY VERIFICATION FAILED: Violations detected above.');
      console.log('===============================================================');
    }
  }

  return {
    success: report.isMatch,
    report
  };
}

// Module export for unit test suite
module.exports = {
  normalizeRelativePath,
  resolveBaselinePath,
  parseCsv,
  parseBaselineCsv,
  inventoryDirectory,
  compareInventories,
  verifyProtectedFolder
};

// Direct CLI Execution
if (require.main === module) {
  const result = verifyProtectedFolder({ verbose: true });
  process.exit(result.success ? 0 : 1);
}
