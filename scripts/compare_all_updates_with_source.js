'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve('c:/Users/bader/Desktop/QMS Updated');
const EXTRACTED_DIR = path.join(ROOT, 'scratch', 'extracted_updates');

function sha256(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
  } catch (_) {
    return null;
  }
}

function walkDir(dir) {
  const files = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        files.push(...walkDir(full));
      } else if (e.isFile()) {
        files.push(full);
      }
    }
  } catch (_) {}
  return files;
}

const auditData = JSON.parse(fs.readFileSync(path.join(ROOT, 'scratch', 'all_extracted_updates_audit.json'), 'utf8'));

console.log('=== Deep Behavioral Comparison of Extracted Updates vs. Source ===\n');

for (const [pkgName, pkg] of Object.entries(auditData)) {
  console.log(`\n===============================================================`);
  console.log(`PACKAGE: ${pkgName}`);
  if (pkg.manifest) {
    console.log(`Target Version: ${pkg.manifest.targetVersion || pkg.manifest.packageVersion || 'N/A'}`);
    console.log(`Description:    ${pkg.manifest.description || 'N/A'}`);
  }
  console.log(`Total Files:    ${pkg.totalFiles}`);
  console.log(`---------------------------------------------------------------`);

  const payloadFiles = pkg.files.filter(f => f.relPath.startsWith('payload/') || f.relPath.startsWith('source-changes/'));
  for (const pf of payloadFiles) {
    // Map to repository source file
    let sourceRel = pf.relPath.replace(/^(payload|source-changes)\//, '');
    let fullSourcePath = path.join(ROOT, sourceRel);

    const existsInSource = fs.existsSync(fullSourcePath);
    let hashMatch = false;
    let sourceHash = null;

    if (existsInSource) {
      sourceHash = sha256(fullSourcePath);
      hashMatch = (sourceHash === pf.hash);
    }

    console.log(`  File: ${pf.relPath.padEnd(45)} -> Source: ${sourceRel}`);
    console.log(`        Exists in Source: ${existsInSource} | Hash Match: ${hashMatch} | Size: ${pf.size} bytes`);
  }
}
