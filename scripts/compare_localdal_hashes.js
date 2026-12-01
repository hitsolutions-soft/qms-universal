const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

function getHash(filePath) {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const files = [
  { name: 'Workspace backend/config/localDAL.js', path: 'backend/config/localDAL.js' },
  { name: 'Protected folder localDAL.js', path: 'Direst Client .bat Upadates/localDAL.js' },
  { name: 'v1.0.17 payload localDAL.js', path: 'scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/config/localDAL.js' },
  { name: 'v1.0.17 source-changes localDAL.js', path: 'scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/source-changes/backend/config/localDAL.js' },
  { name: 'Transfer_ManualCall collected localDAL.js', path: 'scratch/extracted_updates/HitzQMS_Transfer_ManualCall_20261021_144009/backend/config/localDAL.js' },
  { name: 'Client_Baseline (2) dal.js', path: 'scratch/extracted_updates/HitzQMS_Client_Baseline (2)/HitzQMS_Client_Baseline/dal.js' }
];

for (const f of files) {
  const full = path.resolve('c:/Users/bader/Desktop/QMS Updated', f.path);
  const size = fs.existsSync(full) ? fs.statSync(full).size : 0;
  console.log(`${f.name}:\n  Size: ${size} bytes\n  SHA256: ${getHash(full)}`);
}
