const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

function getHash(filePath) {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const files = [
  { name: 'Workspace backend/routes/counters.js', path: 'backend/routes/counters.js' },
  { name: 'v1.0.17 payload counters.js', path: 'scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/routes/counters.js' },
  { name: 'HITZQMS_UPDATE_PACKAGE counters.js', path: 'scratch/extracted_updates/HITZQMS_UPDATE_PACKAGE/payload/backend/routes/counters.js' },
  { name: 'Transfer_ManualCall collected counters.js', path: 'scratch/extracted_updates/HitzQMS_Transfer_ManualCall_20261021_144009/backend/routes/counters.js' }
];

for (const f of files) {
  const full = path.resolve('c:/Users/bader/Desktop/QMS Updated', f.path);
  const size = fs.existsSync(full) ? fs.statSync(full).size : 0;
  console.log(`${f.name}:\n  Size: ${size} bytes\n  SHA256: ${getHash(full)}`);
}
