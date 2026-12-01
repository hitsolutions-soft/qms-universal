const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

function getHash(filePath) {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const files = [
  { name: 'Workspace main.js', path: 'main.js' },
  { name: 'v1.0.17 payload main.js', path: 'scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/main.js' },
  { name: 'HITZQMS_UPDATE_PACKAGE main.js', path: 'scratch/extracted_updates/HITZQMS_UPDATE_PACKAGE/payload/main.js' }
];

for (const f of files) {
  const full = path.resolve('c:/Users/bader/Desktop/QMS Updated', f.path);
  const size = fs.existsSync(full) ? fs.statSync(full).size : 0;
  console.log(`${f.name}:\n  Size: ${size} bytes\n  SHA256: ${getHash(full)}`);
}
