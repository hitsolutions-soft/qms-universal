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

const updates = fs.readdirSync(EXTRACTED_DIR).filter(name => {
  return fs.statSync(path.join(EXTRACTED_DIR, name)).isDirectory();
});

console.log(`Found ${updates.length} extracted update packages in scratch/extracted_updates.\n`);

const results = {};

for (const updateName of updates) {
  const updatePath = path.join(EXTRACTED_DIR, updateName);
  const allFiles = walkDir(updatePath);
  
  results[updateName] = {
    totalFiles: allFiles.length,
    manifest: null,
    files: []
  };

  // Check for manifest
  const manifestPath = path.join(updatePath, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      results[updateName].manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (_) {}
  }

  // Find apply/rollback scripts and source/payload files
  for (const f of allFiles) {
    const relToUpdate = path.relative(updatePath, f).replace(/\\/g, '/');
    const size = fs.statSync(f).size;
    const hash = sha256(f);
    results[updateName].files.push({
      relPath: relToUpdate,
      size,
      hash
    });
  }
}

const outPath = path.join(ROOT, 'scratch', 'all_extracted_updates_audit.json');
fs.writeFileSync(outPath, JSON.stringify(results, null, 2), 'utf8');
console.log(`Saved audit of ${Object.keys(results).length} update packages to ${outPath}`);
