const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

function getHash(filePath) {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const files = [
  { name: 'Workspace installer/update_package/apply_update.ps1', path: 'installer/update_package/apply_update.ps1' },
  { name: 'Root HITZQMS_UPDATE_PACKAGE/apply_update.ps1', path: 'HITZQMS_UPDATE_PACKAGE/apply_update.ps1' },
  { name: 'Update Package v1.0.11 apply_update.ps1', path: 'scratch/extracted_updates/HITZQMS_UPDATE_PACKAGE/apply_update.ps1' },
  { name: 'Update Package v1.0.14 apply_update.ps1', path: 'scratch/extracted_updates/HITZQMS_MANUAL_TRANSFER_LAYOUT_v1.0.14/apply_update.ps1' },
  { name: 'Update Package v1.0.17 apply_update.ps1', path: 'scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/apply_update.ps1' }
];

for (const f of files) {
  const full = path.resolve('c:/Users/bader/Desktop/QMS Updated', f.path);
  const size = fs.existsSync(full) ? fs.statSync(full).size : 0;
  console.log(`${f.name}:\n  Size: ${size} bytes\n  SHA256: ${getHash(full)}`);
}
